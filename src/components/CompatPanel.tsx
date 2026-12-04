import { useRef, useState } from 'react';
import type { Workbench } from '../state/useWorkbench';
import { generateCompatPackage, parseCompatPackage } from '../core/compat/package';
import { remapOneString, verifyCompatPackage } from '../core/compat/verify';
import { reportToMarkdown } from '../core/compat/report-md';
import { renderGrammarText } from '../core/compat/naming';
import { renderOrigTree } from '../core/compat/backmap';
import { grammarFingerprint } from '../core/serialize';
import { downloadJson, downloadText } from '../utils/download';
import type { CompatPackage, VerificationReport } from '../core/compat/types';

type RemapView =
  | { ok: true; leaf: string; text: string; path: string[]; steps: number }
  | { ok: false; error: string }
  | null;

/**
 * 文法兼容导出面板：
 * 冻结当前编辑稿 → 保来源转换为“无空右侧/无单位规则/左角图无环”的消费端协议文法 →
 * 有限域对照与新树回原树验证 → 下载带两份文法/阶段/标志/映射的兼容 JSON 包与报告。
 * 本面板只读取 wb.draft，绝不调用 wb.setDraft，导出不会破坏原编辑文法。
 */
export function CompatPanel({ wb }: { wb: Workbench }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<{ cancelled: boolean }>({ cancelled: false });

  const [startsText, setStartsText] = useState(() => wb.compiled.grammar?.startSymbol ?? 'S');
  const [prefix, setPrefix] = useState('Aux');
  const [organization, setOrganization] = useState<'inline' | 'shared-tail'>('inline');
  const [maxRules, setMaxRules] = useState(600);
  const [maxSymbols, setMaxSymbols] = useState(6000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [pkg, setPkg] = useState<CompatPackage | null>(null);
  const [report, setReport] = useState<VerificationReport | null>(null);
  const [remapStart, setRemapStart] = useState('');
  const [remapInput, setRemapInput] = useState('');
  const [remapView, setRemapView] = useState<RemapView>(null);

  const currentFingerprint = grammarFingerprint(wb.draft);
  const revoked = pkg !== null && pkg.source.draftFingerprint !== currentFingerprint;
  const draftEligible = wb.compiled.eligible && !!wb.compiled.grammar;
  const primaryName = wb.experimentName || 'grammar';

  const parseStarts = (): string[] =>
    startsText
      .split(/[,，\s]+/u)
      .map((s) => s.trim())
      .filter(Boolean);

  const handleGenerate = async () => {
    if (!draftEligible || !wb.compiled.grammar) {
      setMsg('当前文法不可编译，无法导出兼容包：请先按文法稿诊断修复。');
      return;
    }
    const starts = parseStarts();
    if (starts.length === 0) {
      setMsg('公共起点列表不能为空：至少填写一个不得改名、需要分别调用的起点。');
      return;
    }
    const missing = starts.filter((s) => !wb.compiled.grammar!.nonterminals.includes(s));
    if (missing.length > 0) {
      setMsg(`公共起点不在 NT 声明中：${missing.join('、')}（请检查名称，原名必须与 NT: 声明一致）。`);
      return;
    }
    if (!/^[\p{L}_][\p{L}0-9_]*$/u.test(prefix.trim())) {
      setMsg('辅助名前缀非法：需以 Unicode 字母或下划线开头，且只含字母/数字/下划线。');
      return;
    }

    cancelRef.current = { cancelled: false };
    setBusy(true);
    setMsg('正在执行集合分析、保来源转换与有限域验证…');
    setPkg(null);
    setReport(null);
    setRemapView(null);
    await new Promise((resolve) => setTimeout(resolve, 30)); // 让按钮态先绘制
    try {
      const out = await generateCompatPackage({
        draft: wb.draft,
        draftVersion: wb.draftVersion,
        nowIso: new Date().toISOString(),
        verify: true,
        options: {
          publicStarts: starts,
          auxPrefix: prefix.trim(),
          organization,
          budget: {
            maxRules: Number.isFinite(maxRules) && maxRules > 0 ? maxRules : 600,
            maxRhsSymbols: Number.isFinite(maxSymbols) && maxSymbols > 0 ? maxSymbols : 6000,
            maxOps: 200_000,
          },
          maxLength: 6,
          maxEnumeratedStrings: 200_000,
          cancel: cancelRef.current,
        },
      });
      if (out.outcome === 'cancelled') {
        setMsg('已取消转换：原编辑文法稿与版本均未改动，可调整规格后重新生成（取消恢复）。');
        return;
      }
      setPkg(out.package);
      setReport(out.package.verification ?? null);
      setRemapStart(out.package.namingSpec.publicStarts[0] ?? '');
      const m = out.package.result.metrics;
      if (out.outcome === 'incomplete' || out.package.result.status === 'incomplete') {
        setMsg(
          `未在声明预算内完成：保留 ${out.package.result.unconvertedParts.length} 项具体未转换部分，已拒绝标完整兼容；可调大预算或简化文法后重试。`,
        );
      } else {
        const rep = out.package.verification;
        setMsg(
          `兼容包已生成（${out.package.packageVersion}）：${m.ruleCount} 规则 / 右侧 ${m.rhsSymbolTotal} 符号 / 辅助 ${m.auxNameCount} 名 / 来源步骤 ${m.sourceStepCount}；` +
            (rep
              ? `有限域对照 ${rep.matched}/${rep.totalCompared} 一致，树回映 ${rep.remapSucceeded}/${rep.remapChecked} 成功，结论 ${rep.conclusion}。`
              : '未运行验证。'),
        );
      }
    } catch (e) {
      setMsg('生成失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = () => {
    cancelRef.current.cancelled = true;
    setMsg('已请求取消，将在当前阶段边界停止…');
  };

  const handleImport = async (file: File) => {
    try {
      const data = JSON.parse(await file.text()) as unknown;
      const parsed = parseCompatPackage(data);
      if (!parsed.ok) {
        setMsg('兼容包导入被拒绝：' + parsed.error);
        return;
      }
      setBusy(true);
      setMsg('已读入兼容包，正在仅凭包内容从零重读验证（不使用生成时内存）…');
      const rep = await verifyCompatPackage(parsed.pkg, { nowIso: new Date().toISOString() });
      parsed.pkg.verification = rep;
      setPkg(parsed.pkg);
      setReport(rep);
      setRemapStart(parsed.pkg.namingSpec.publicStarts[0] ?? '');
      setRemapView(null);
      setMsg(`重读验证完成：${rep.conclusion}；接受性对照 ${rep.matched}/${rep.totalCompared}；回映 ${rep.remapSucceeded}/${rep.remapChecked}。`);
    } catch (e) {
      setMsg('兼容包导入失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleRemap = () => {
    if (!pkg || !remapStart || remapInput === '') {
      setRemapView({ ok: false, error: '请选择公共起点并输入一个要回映的串。' });
      return;
    }
    const r = remapOneString(pkg, remapStart, remapInput);
    if (!r.ok) {
      setRemapView({ ok: false, error: r.error });
      return;
    }
    setRemapView({
      ok: true,
      leaf: r.leaf,
      text: renderOrigTree(r.origTree),
      path: r.rulePath,
      steps: r.sourceStepCount,
    });
  };

  const downloadPackage = () => {
    if (!pkg) return;
    downloadJson(`${primaryName}-compat-${pkg.packageVersion}.json`, pkg);
  };
  const downloadReport = () => {
    if (!pkg || !report) return;
    downloadText(`${primaryName}-compat-report.md`, reportToMarkdown(pkg, report), 'text/markdown');
  };
  const downloadGrammarText = () => {
    if (!pkg) return;
    downloadText(
      `${primaryName}-compat-grammar.txt`,
      renderGrammarText(pkg.result.grammar.nonterminals, pkg.result.grammar.startSymbol, pkg.result.grammar.rules),
      'text/plain',
    );
  };

  return (
    <div className="panel" data-testid="compat-panel">
      <h2>
        文法兼容导出
        <span className="tag">冻结基础文法 · 消费器协议：无空右侧 / 无单位规则 / 左角图无环 · acceptsEmpty 独立标志</span>
      </h2>

      <div className="stack">
        <div className="hrow">
          <label className="small nowrap" htmlFor="compat-starts">
            不得改名的公共起点（逗号分隔，每个分别可调用）
          </label>
          <input
            id="compat-starts"
            type="text"
            value={startsText}
            onChange={(e) => setStartsText(e.target.value)}
            style={{ flex: 1, minWidth: 180 }}
            placeholder="如 A 或 C, D"
            data-testid="compat-starts-input"
          />
          <button
            type="button"
            onClick={() => wb.compiled.grammar && setStartsText(wb.compiled.grammar.startSymbol)}
            title="填入当前文法稿的 START"
          >
            取当前 START
          </button>
        </div>

        <div className="hrow">
          <label className="small nowrap" htmlFor="compat-prefix">
            辅助名合法前缀
          </label>
          <input
            id="compat-prefix"
            type="text"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            style={{ width: 120 }}
            data-testid="compat-prefix-input"
          />
          <span className="small muted">生成名形如 {prefix || 'Aux'}…；与原名碰撞时稳定追加 _2/_3，不合并符号</span>
        </div>

        <div className="hrow" role="radiogroup" aria-label="转换组织">
          <span className="small nowrap">组织方式：</span>
          <label className="small compat-radio">
            <input
              type="radio"
              name="compat-org"
              checked={organization === 'inline'}
              onChange={() => setOrganization('inline')}
            />
            内联替代（少辅助名，规则体展开）
          </label>
          <label className="small compat-radio">
            <input
              type="radio"
              name="compat-org"
              checked={organization === 'shared-tail'}
              onChange={() => setOrganization('shared-tail')}
            />
            共享尾部辅助（少复制，多一次回映展开）
          </label>
        </div>

        <div className="hrow">
          <label className="small nowrap">
            预算：最大规则数
            <input
              type="number"
              min={1}
              value={maxRules}
              onChange={(e) => setMaxRules(Number(e.target.value))}
              style={{ width: 90, marginLeft: 6 }}
              data-testid="compat-max-rules"
            />
          </label>
          <label className="small nowrap">
            最大右侧符号总量
            <input
              type="number"
              min={1}
              value={maxSymbols}
              onChange={(e) => setMaxSymbols(Number(e.target.value))}
              style={{ width: 110, marginLeft: 6 }}
              data-testid="compat-max-symbols"
            />
          </label>
          <span className="small muted">超预算即保留具体未转换部分并拒绝标完整兼容</span>
        </div>

        <div className="btn-row">
          <button type="button" onClick={handleGenerate} disabled={busy || !draftEligible} data-testid="compat-generate-btn">
            {busy ? '转换验证中…' : '生成兼容导出'}
          </button>
          <button type="button" onClick={handleCancel} disabled={!busy}>
            取消
          </button>
          <button type="button" onClick={() => fileRef.current?.click()}>
            导入兼容包并重读验证
          </button>
          <button type="button" onClick={downloadPackage} disabled={!pkg}>
            下载兼容 JSON 包
          </button>
          <button type="button" onClick={downloadGrammarText} disabled={!pkg}>
            下载新文法稿文本
          </button>
          <button type="button" onClick={downloadReport} disabled={!report}>
            下载验证报告(MD)
          </button>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleImport(f);
          }}
        />

        {!draftEligible && (
          <div className="diag error">当前文法稿存在编译错误，兼容导出要求冻结一份可编译基础文法；导出不会修改你的编辑稿。</div>
        )}
        {msg && <div className="small" style={{ color: 'var(--accent-2)' }}>{msg}</div>}

        {revoked && (
          <div className="banner stale" data-testid="compat-revoked-banner">
            原文法稿已修改（规则 v{wb.draftVersion}，指纹 {currentFingerprint.slice(0, 12)}），与本包绑定的冻结指纹{' '}
            {pkg?.source.draftFingerprint.slice(0, 12)} 不一致：该包的完整兼容资格已立即撤销，请重新生成。旧包仍可作为冻结快照下载/重读。
          </div>
        )}
        {pkg?.result.status === 'incomplete' && (
          <div className="banner cancelled">该包为未完成转换：不能作为完整兼容交付；未转换部分如下。</div>
        )}
      </div>

      {pkg && (
        <>
          <div className="divider" />
          <div className="compat-version-lines small mono">
            <div>结果包：{pkg.packageVersion}（content {pkg.result.contentHash.slice(0, 16)}）</div>
            <div>转换规格：{pkg.transformSpec.id} v{pkg.transformSpec.version} ｜ 命名规格：{pkg.namingSpec.specVersion} ｜ 报告：{report?.reportVersion ?? '未生成'}</div>
            <div>冻结原文法：v{pkg.source.draftVersion} / {pkg.source.draftFingerprint}</div>
          </div>

          <div className="stat-grid" style={{ marginTop: 8 }} data-testid="compat-metrics">
            <div>新规则数：<b>{pkg.result.metrics.ruleCount}</b></div>
            <div>右侧符号总量：<b>{pkg.result.metrics.rhsSymbolTotal}</b></div>
            <div>辅助名数：<b>{pkg.result.metrics.auxNameCount}</b>（{pkg.result.metrics.auxNames.join('、') || '无'}）</div>
            <div>来源步骤总数：<b>{pkg.result.metrics.sourceStepCount}</b></div>
            <div>原规则 / 裁剪：<b>{pkg.result.metrics.originalRuleCount}</b> / {pkg.result.metrics.prunedRuleCount}</div>
            <div>默认入口 acceptsEmpty：<b>{String(pkg.result.acceptsEmpty[pkg.result.defaultStart] ?? false)}</b></div>
          </div>

          <div className="hrow" style={{ marginTop: 8 }}>
            {pkg.result.entries.map((e) => (
              <span key={e.name} className={`badge ${e.acceptsEmpty ? 'warn' : 'info'}`}>
                起点 {e.name}：acceptsEmpty={String(e.acceptsEmpty)}，规则 {e.ruleIds.length} 条
              </span>
            ))}
            {report && (
              <span className={`badge ${report.conclusion === 'pass-domain-limited' ? 'ok' : 'err'}`}>
                有限域对照 {report.conclusion}
              </span>
            )}
            {report && <span className={`badge ${report.consumerStructureOk ? 'ok' : 'err'}`}>独立消费器结构 {report.consumerStructureOk ? '通过' : '拒绝'}</span>}
          </div>

          {pkg.result.unconvertedParts.length > 0 && (
            <div className="scroll-box" style={{ maxHeight: 140, marginTop: 8 }}>
              {pkg.result.unconvertedParts.map((u, i) => (
                <div key={i} className="fail-item">
                  [{u.stage}] {u.symbol ? `${u.symbol} ` : ''}{u.form} —— {u.reason}
                </div>
              ))}
            </div>
          )}

          <details style={{ marginTop: 8 }} open={organization === 'shared-tail'}>
            <summary className="small" style={{ cursor: 'pointer', color: 'var(--accent)' }}>
              转换阶段与保持语言说明（{pkg.result.stages.length} 阶段）
            </summary>
            <div className="scroll-box" style={{ maxHeight: 220, marginTop: 6 }}>
              {pkg.result.stages.map((s) => (
                <div key={s.stage} style={{ padding: '6px 8px', borderBottom: '1px solid rgba(43,56,86,.5)' }}>
                  <div className="small" style={{ color: 'var(--accent-2)' }}>
                    {s.title} <span className="muted mono">[{s.stage}] {s.before.rules}→{s.after.rules} 规则，{s.before.rhsSymbols}→{s.after.rhsSymbols} 符号</span>
                  </div>
                  <div className="small muted" style={{ marginTop: 2 }}>{s.invariant}</div>
                  {s.notes.map((n, i) => (
                    <div key={i} className="small mono" style={{ color: 'var(--muted)', marginTop: 2 }}>· {n}</div>
                  ))}
                </div>
              ))}
            </div>
          </details>

          <details style={{ marginTop: 8 }}>
            <summary className="small" style={{ cursor: 'pointer', color: 'var(--accent)' }}>
              转换后文法稿（只读，不会回写编辑器）
            </summary>
            <pre className="compat-pre mono">{renderGrammarText(pkg.result.grammar.nonterminals, pkg.result.grammar.startSymbol, pkg.result.grammar.rules)}</pre>
          </details>

          {report && (
            <div style={{ marginTop: 8 }}>
              <div className="small" style={{ color: 'var(--accent-2)' }}>
                有限对照域（仅验证此域，非一般等价证明）：字母表 {JSON.stringify(report.domain.alphabet)}
                {report.domain.alphabetTruncated ? '（截断）' : ''}，长度 ≤ {report.domain.maxLength}，每起点 {report.domain.totalStrings} 串；
                共对照 {report.totalCompared}，一致 {report.matched}，不一致 {report.mismatches.length}；
                树回映 {report.remapSucceeded}/{report.remapChecked} 成功。
              </div>
              {report.mismatches.slice(0, 10).map((m, i) => (
                <div key={i} className="fail-item">
                  MISMATCH {m.start} {JSON.stringify(m.input)} 原={String(m.originalAccepted)} 新={String(m.compatAccepted)}
                </div>
              ))}
              {report.remapFailures.slice(0, 10).map((f, i) => (
                <div key={i} className="fail-item">
                  REMAP-FAIL {f.start} {JSON.stringify(f.input)}：{f.error}
                </div>
              ))}
              <div className="small muted" style={{ marginTop: 4 }}>{report.disclaimer}</div>
              <div className="small mono muted" style={{ marginTop: 4 }}>
                命令行：<code>npm run consumer -- validate {primaryName}-compat-*.json</code> ｜ <code>npm run compat:check -- &lt;包.json&gt;</code>
              </div>
            </div>
          )}

          <div className="divider" />
          <div className="small" style={{ color: 'var(--accent)' }}>新树 → 原规则树来源回映演示</div>
          <div className="hrow" style={{ marginTop: 6 }}>
            <select value={remapStart} onChange={(e) => setRemapStart(e.target.value)} style={{ minWidth: 110 }} aria-label="回映起点">
              {pkg.result.entries.map((e) => (
                <option key={e.name} value={e.name}>
                  {e.name}（acceptsEmpty={String(e.acceptsEmpty)}）
                </option>
              ))}
            </select>
            <input
              type="text"
              value={remapInput}
              onChange={(e) => setRemapInput(e.target.value)}
              placeholder="输入新文法接受的串，如 baa / bx"
              style={{ flex: 1, minWidth: 160 }}
              data-testid="compat-remap-input"
            />
            <button type="button" onClick={handleRemap}>回映为原树并核叶串</button>
          </div>
          {remapView && (
            remapView.ok ? (
              <div className="compat-remap" data-testid="compat-remap-ok">
                <div className="small" style={{ color: 'var(--ok)' }}>
                  回映成功：叶串 “{remapView.leaf}”；新树规则路径 {remapView.path.length} 节点，累计来源步骤 {remapView.steps}。
                </div>
                <pre className="compat-pre mono">{remapView.text}</pre>
              </div>
            ) : (
              <div className="diag error" data-testid="compat-remap-fail">{remapView.error}</div>
            )
          )}
        </>
      )}
    </div>
  );
}
