import {
  fetchBytes,
  fetchText,
  parseJson,
  SourceFormatError,
  str,
} from './adapter.ts';
import type {RawPayload, SourceAdapter} from './adapter.ts';
import {extractFdmaReport} from './fdma-pdf.ts';
import type {FdmaReportExtraction} from './fdma-pdf.ts';
import {
  BoundedCache,
  capText,
  jstIsoOrNull,
  mapLimit,
  normalizeDigits,
  obj,
} from './shared.ts';

/**
 * ------------------------------------------------------------------
 * 総務省消防庁の災害情報一覧と被害報 PDF。PDF 被害表は抽出が
 * 証明可能に安全な場合のみ構造化する（fdma-pdf.ts 参照）。
 * ------------------------------------------------------------------
 */

/**
 * ------------------
 * 全角数字 -> 半角。報告タイトル用（共通実装）。
 * ------------------
 */
const normalizeFullWidthDigits = normalizeDigits;

/**
 * ------------------
 * 令和N年M月D日 -> ISO 日付（JST 真夜中）、または null。
 * ------------------
 */
function reiwaDateIso(year: string, month: string, day: string): string | null {
  const reiwaYear = Number(year);
  if (!Number.isInteger(reiwaYear) || reiwaYear < 1 || reiwaYear > 99) {
    return null;
  }
  // ------------------
  // 実在する暦日だけを通す（2月31日等を弾く）。
  // ------------------
  return jstIsoOrNull(2018 + reiwaYear, Number(month), Number(day));
}

/**
 * ------------------------------------------------------------------
 * HTML インデックス（災害情報一覧）からの FDMA 災害報告。各
 * エントリは PDF（被害及び消防機関等の対応状況 第N報）へリンクし、
 * インデックスタイトルが災害日、報告番号、更新日を持つ。
 *
 * PDF 被害表は抽出が証明可能に安全な場合に構造化する
 * （fdma-pdf.ts: 表形状＋算術恒等式）。そうでなければイベントは
 * 見出しのみのまま。取得は節度を持って行う。最近の報告のみ
 * （90日以内に更新、または日付なし）、1ポーリングあたり最大24 PDF、
 * 同時実行3、各5 MB / 20秒、URL+title でプロセス内キャッシュし
 * 報告版を1回だけ取得する。失敗した PDF でポーリングを失敗させる
 * ことは決してない。再起動後、ウィンドウから外れた報告は構造化
 * 被害を失う（見出しイベントは残る）。内容は出典表示付き PDL 1.0。
 * ------------------------------------------------------------------
 */
const FDMA_PDF_CACHE = new BoundedCache<FdmaReportExtraction>(128);
const FDMA_RECENT_MS = 90 * 24 * 3600_000;
const FDMA_MAX_PDFS_PER_POLL = 24;

interface FdmaIndexEntry {
  path: string;
  title: string;
  reportNumber: number | null;
  occurredAt: string | null;
}

function parseFdmaIndex(html: string): FdmaIndexEntry[] {
  if (!html.includes('災害情報一覧')) {
    throw new SourceFormatError(
      '消防庁 災害情報一覧ページの形式を認識できませんでした',
    );
  }
  const out: FdmaIndexEntry[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(
    /<a href="(\/disaster\/info\/items\/[^"]+\.pdf)"[^>]*>([\s\S]*?)<\/a>/g,
  )) {
    const path = m[1]!;
    // ------------------
    // インデックスは各報告を2回掲載する
    // ------------------
    if (seen.has(path)) continue;
    seen.add(path);
    const title = capText(
      normalizeFullWidthDigits(
        m[2]!.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' '),
      )
        .replace(/\s+/g, ' ')
        .trim(),
      300,
    );
    if (!title) continue;
    const report = title.match(/第\s*(\d+)\s*報/);
    const disasterDate = title.match(
      /令和\s*(\d+)\s*年\s*(\d+)\s*月\s*(\d+)\s*日/,
    );
    const updated = title.match(
      /R\s*(\d+)\s*[.．]\s*(\d+)\s*[.．]\s*(\d+)\s*(?:更新|時点)/,
    );
    out.push({
      path,
      title,
      reportNumber:
        report && Number(report[1]) <= 10000 ? Number(report[1]) : null,
      occurredAt: updated
        ? reiwaDateIso(updated[1]!, updated[2]!, updated[3]!)
        : disasterDate
          ? reiwaDateIso(disasterDate[1]!, disasterDate[2]!, disasterDate[3]!)
          : null,
    });
  }
  return out.slice(0, 500);
}

/**
 * ------------------------------------------------------------------
 * 生ペイロードに埋め込まれた PDF 抽出結果を検証する。形が崩れて
 * いれば見出しのみに落とし、型の合わない被害数を表示しない。
 * ------------------------------------------------------------------
 */
function validateExtraction(value: unknown): FdmaReportExtraction {
  const extraction = obj(value);
  const countOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000_000
      ? v
      : null;
  const row = (v: unknown) => {
    const r = obj(v);
    if (typeof r.name !== 'string' || !r.name) return null;
    return {
      name: capText(r.name, 20),
      deaths: countOrNull(r.deaths),
      deathsRelated: countOrNull(r.deathsRelated),
      missing: countOrNull(r.missing),
      injuredSerious: countOrNull(r.injuredSerious),
      injuredMinor: countOrNull(r.injuredMinor),
      injuredTotal: countOrNull(r.injuredTotal),
      humanTotal: countOrNull(r.humanTotal),
      housesDestroyed: countOrNull(r.housesDestroyed),
      housesHalfDestroyed: countOrNull(r.housesHalfDestroyed),
      housesFloodAbove: countOrNull(r.housesFloodAbove),
      housesFloodBelow: countOrNull(r.housesFloodBelow),
      housesPartial: countOrNull(r.housesPartial),
      housesTotal: countOrNull(r.housesTotal),
    };
  };
  const damageRaw = obj(extraction.damage);
  const total = row(damageRaw.total);
  const prefectures = Array.isArray(damageRaw.prefectures)
    ? damageRaw.prefectures
        .slice(0, 47)
        .map(row)
        .filter((r): r is NonNullable<typeof r> => r !== null)
    : [];
  const hq = Array.isArray(extraction.hq)
    ? extraction.hq
        .filter((h): h is string => typeof h === 'string')
        .slice(0, 100)
        .map(h => capText(h, 200))
    : [];
  return {
    damage: total ? {prefectures, total} : null,
    hq,
  };
}

/**
 * ------------------
 * 消防庁 災害情報一覧のアダプタ。直近報はPDF被害表も検証する。
 * ------------------
 */
export const fdmaAdapter: SourceAdapter = Object.freeze<SourceAdapter>({
  id: 'fdma',
  pollIntervalSec: 3600,
  requiresCredential: false,
  async fetch(ctx): Promise<RawPayload> {
    const index = await fetchText(ctx, 'https://www.fdma.go.jp/disaster/info/');
    const entries = parseFdmaIndex(index.body);
    const candidates = entries
      .filter(e => {
        if (e.occurredAt === null) return true;
        const age = ctx.now.getTime() - Date.parse(e.occurredAt);
        // ------------------
        // 未来日付の報告を「直近」として取得しない。
        // ------------------
        return age >= -86400_000 && age <= FDMA_RECENT_MS;
      })
      .slice(0, FDMA_MAX_PDFS_PER_POLL);
    const reports: Record<string, FdmaReportExtraction> = {};
    await mapLimit(candidates, 3, async entry => {
      const pdfUrl = `https://www.fdma.go.jp${entry.path}`;
      const cacheKey = `${pdfUrl}|${entry.title}`;
      const cached = FDMA_PDF_CACHE.get(cacheKey);
      if (cached) {
        reports[entry.path] = cached;
        return;
      }
      try {
        // ------------------
        // 上限付きで読みながら判定する（全量読んでから捨てない）。
        // ------------------
        const data = await fetchBytes(
          ctx,
          pdfUrl,
          {},
          {timeoutMs: 20_000, maxBytes: 5_000_000},
        );
        const extraction = extractFdmaReport(data);
        FDMA_PDF_CACHE.set(cacheKey, extraction);
        reports[entry.path] = extraction;
      } catch {
        // ------------------
        // 1報告の PDF が失敗しても、そのイベントは見出しのみのまま。
        // ------------------
      }
    });
    return {
      body: JSON.stringify({indexHtml: index.body, reports}),
      contentType: 'application/json',
    };
  },
  parse(raw) {
    // ------------------
    // 旧生ペイロードはインデックス HTML のみである。
    // ------------------
    const bundle = raw.trimStart().startsWith('{') ? obj(parseJson(raw)) : null;
    const indexHtml = bundle ? str(bundle.indexHtml) : raw;
    if (!indexHtml) {
      throw new SourceFormatError(
        '消防庁 災害情報一覧の取得バンドル形式を認識できませんでした',
      );
    }
    const reports = bundle ? obj(bundle.reports) : {};
    return parseFdmaIndex(indexHtml).map(entry => {
      const fileName = entry.path
        .split('/')
        .pop()!
        .replace(/\.pdf$/, '');
      const pdfUrl = `https://www.fdma.go.jp${entry.path}`;
      const extraction = validateExtraction(reports[entry.path]);
      const damage = extraction.damage;
      const total = damage?.total;
      const figures = total
        ? [
            total.deaths !== null ? `死者${total.deaths}人` : null,
            total.missing !== null ? `行方不明者${total.missing}人` : null,
            total.injuredTotal !== null
              ? `負傷者${total.injuredTotal}人`
              : null,
            total.housesTotal !== null
              ? `住家被害${total.housesTotal}棟`
              : null,
          ]
            .filter(Boolean)
            .join('、')
        : '';
      return {
        sourceId: 'fdma',
        externalId: `fdma-${fileName}`,
        kind: 'fdma-report' as const,
        title: entry.title,
        body:
          `消防庁の被害報${entry.reportNumber ? `（第${entry.reportNumber}報）` : ''}` +
          `が公開されています。${figures ? `被害の合計は${figures}です。` : ''}` +
          '詳細は消防庁の発表を確認してください。',
        severity: 'info' as const,
        occurredAt: entry.occurredAt,
        metadata: {
          reportNumber: entry.reportNumber,
          reportNo: entry.reportNumber,
          stem: fileName,
          publishedAt: entry.occurredAt,
          pdfUrl,
          sourceUrl: pdfUrl,
          damage,
          hq: extraction.hq,
        },
      };
    });
  },
});
