import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { compileGrammar } from '../core/compiler';
import { tokenizeScalars, type InputToken } from '../core/tokens';
import { ForestParser, type CancelToken } from '../core/parser';
import { createStepRunner, type StepHandle } from '../core/pipeline';
import { computeFiniteInfo, unrankTree, type FiniteInfo, type TreeExtraction } from '../core/tree';
import type {
  CompiledGrammar,
  DerivationResult,
  StepEvent,
} from '../core/types';
import { experimentsDB, type ExperimentRecord } from '../db/idb';
import {
  grammarFingerprint,
  snapshotGrammar,
  type GrammarSnapshot,
  type StoredRun,
} from '../core/serialize';

export interface RunState {
  runId: number;
  runDraftVersion: number;
  runInputVersion: number;
  inputSnapshot: string; // 本次运行绑定的输入文本，永不回填
  draftFingerprint: string;
  status: DerivationResult['status'] | 'idle';
  events: StepEvent[];
  liveSnapshot: ReturnType<ForestParser['snapshot']> | null;
  result: DerivationResult | null;
  finiteInfo: FiniteInfo | null;
  grammarSnapshot: GrammarSnapshot | null;
}

const IDLE_RUN: RunState = {
  runId: 0,
  runDraftVersion: -1,
  runInputVersion: -1,
  inputSnapshot: '',
  draftFingerprint: '',
  status: 'idle',
  events: [],
  liveSnapshot: null,
  result: null,
  finiteInfo: null,
  grammarSnapshot: null,
};

export interface Highlight {
  productionId: string | null;
  nodeId: number | null;
  ranges: [number, number][]; // 标量半开区间
}

export const DEFAULT_DRAFT = `NT: S
START: S
#cat S -> S S
#term S -> "a"`;

export const SAMPLES: Record<string, { draft: string; input: string }> = {
  'Catalan 歧义 S→SS|a': {
    draft: DEFAULT_DRAFT,
    input: 'aaaa',
  },
  '空串与空推导环 S→S|ε': {
    draft: `NT: S
START: S
#loop S -> S
#eps S ->`,
    input: '',
  },
  '左递归表达式 S→Sa|a': {
    draft: `NT: S
START: S
#rec S -> S "a"
#base S -> "a"`,
    input: 'aaa',
  },
  '表情拼接（码点边界）': {
    draft: `NT: S
START: S
#cat S -> S S
#g S -> "😀"
#t S -> "👍"`,
    input: '😀👍😀',
  },
};

function uid(): string {
  return 'exp-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
}

export function useWorkbench() {
  const [experimentId] = useState(() => uid());
  const [experimentName, setExperimentName] = useState('未命名实验');
  const [draft, setDraftState] = useState(DEFAULT_DRAFT);
  const [input, setInputState] = useState('aaaa');
  const [draftVersion, setDraftVersion] = useState(1);
  const [inputVersion, setInputVersion] = useState(1);
  const [budgetLimit, setBudgetLimit] = useState(0);
  const [run, setRun] = useState<RunState>(IDLE_RUN);
  const [highlight, setHighlight] = useState<Highlight>({ productionId: null, nodeId: null, ranges: [] });
  const [rankText, setRankText] = useState('0');
  const [extraction, setExtraction] = useState<TreeExtraction | null>(null);
  const [history, setHistory] = useState<ExperimentRecord[]>([]);
  const [savedRunIds, setSavedRunIds] = useState<string[]>([]);
  const [saveMessage, setSaveMessage] = useState('');
  const [stepping, setStepping] = useState(false);
  const [storedRuns, setStoredRuns] = useState<StoredRun[]>([]);

  const runnerRef = useRef<{
    handle: StepHandle;
    getResult: () => DerivationResult | null;
    getFiniteInfo: () => FiniteInfo | null;
  } | null>(null);
  const runSeq = useRef(0);

  const compiled: CompiledGrammar = useMemo(
    () => compileGrammar(draft, draftVersion),
    [draft, draftVersion],
  );
  const tokenize = useMemo(() => tokenizeScalars(input), [input]);
  const tokens: InputToken[] = tokenize.ok ? tokenize.tokens : [];

  const stale =
    run.status !== 'idle' &&
    (run.runDraftVersion !== draftVersion || run.runInputVersion !== inputVersion);

  // ---- 版本化编辑 ----

  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    setDraftVersion((v) => v + 1); // 改规则：规则身份升版，旧森林立即失效
    setExtraction(null);
    setHighlight({ productionId: null, nodeId: null, ranges: [] });
  }, []);

  const setInput = useCallback((text: string) => {
    setInputState(text);
    setInputVersion((v) => v + 1); // 单改输入：规则身份不变，运行版本另计
    setExtraction(null);
  }, []);

  const loadSample = useCallback((key: string) => {
    const s = SAMPLES[key];
    if (!s) return;
    setDraftState(s.draft);
    setDraftVersion((v) => v + 1);
    setInputState(s.input);
    setInputVersion((v) => v + 1);
    setRun(IDLE_RUN);
    runnerRef.current = null;
    setStepping(false);
    setExtraction(null);
    setRankText('0');
    setHighlight({ productionId: null, nodeId: null, ranges: [] });
  }, []);

  const discardRun = useCallback(() => {
    runnerRef.current = null;
    setStepping(false);
    setRun(IDLE_RUN);
    setExtraction(null);
    setHighlight({ productionId: null, nodeId: null, ranges: [] });
  }, []);

  // ---- 运行 ----

  const startRunContext = useCallback((): {
    ok: boolean;
    cancelToken?: CancelToken;
    snapshot?: GrammarSnapshot;
    fingerprint?: string;
  } => {
    if (!compiled.eligible || !compiled.grammar || !tokenize.ok) return { ok: false };
    runnerRef.current = null;
    const mySeq = ++runSeq.current;
    const snap = snapshotGrammar(compiled.grammar, draftVersion, draft);
    const fingerprint = grammarFingerprint(draft);
    setRun({
      runId: mySeq,
      runDraftVersion: draftVersion,
      runInputVersion: inputVersion,
      inputSnapshot: input,
      draftFingerprint: fingerprint,
      status: 'running',
      events: [],
      liveSnapshot: null,
      result: null,
      finiteInfo: null,
      grammarSnapshot: snap,
    });
    setExtraction(null);
    setRankText('0');
    return { ok: true, snapshot: snap, fingerprint };
  }, [compiled, tokenize.ok, draftVersion, inputVersion, draft, input]);

  const runFull = useCallback(() => {
    const ctx = startRunContext();
    if (!ctx.ok || !compiled.grammar || !tokenize.ok) return;
    const parser = new ForestParser(compiled.grammar, tokenize.tokens, {
      budgetLimit: budgetLimit > 0 ? budgetLimit : 0,
    });
    const result = parser.runToEnd();
    const finiteInfo = result.rootId !== null ? computeFiniteInfo(result.nodes) : null;
    setStepping(false);
    setRun((prev) => {
      if (prev.runDraftVersion !== draftVersion || prev.runInputVersion !== inputVersion) {
        return prev; // 旧任务不能回填：编辑期间完成的运行丢弃
      }
      return {
        ...prev,
        status: result.status,
        events: result.events,
        liveSnapshot: null,
        result,
        finiteInfo,
      };
    });
  }, [startRunContext, compiled, tokenize, budgetLimit, draftVersion, inputVersion]);

  const startStepping = useCallback(() => {
    const ctx = startRunContext();
    if (!ctx.ok || !compiled.grammar || !tokenize.ok) return;
    runnerRef.current = createStepRunner(compiled.grammar, tokenize.tokens, {
      budgetLimit: budgetLimit > 0 ? budgetLimit : 0,
    });
    setStepping(true);
    setRun((prev) => ({ ...prev, status: 'running' }));
  }, [startRunContext, compiled, tokenize, budgetLimit]);

  const pullSnapshot = useCallback(() => {
    const r = runnerRef.current;
    if (!r) return;
    const snap = r.handle.snapshot();
    setRun((prev) =>
      prev.status === 'running' ? { ...prev, liveSnapshot: snap, events: snap ? snap.events : prev.events } : prev,
    );
  }, []);

  const stepOnce = useCallback(() => {
    const r = runnerRef.current;
    if (!r) return;
    const out = r.handle.next();
    if (out.done) {
      const result = r.getResult();
      const info = r.getFiniteInfo();
      runnerRef.current = null;
      setStepping(false);
      setRun((prev) => ({
        ...prev,
        status: result?.status ?? 'complete',
        result,
        finiteInfo: info,
        liveSnapshot: null,
        events: result?.events ?? prev.events,
      }));
    } else {
      pullSnapshot();
    }
  }, [pullSnapshot]);

  const drainToEnd = useCallback(() => {
    const r = runnerRef.current;
    if (!r) return;
    let guard = 0;
    while (guard++ < 1_000_000) {
      if (r.handle.next().done) break;
    }
    const result = r.getResult();
    const info = r.getFiniteInfo();
    runnerRef.current = null;
    setStepping(false);
    setRun((prev) => ({
      ...prev,
      status: result?.status ?? 'complete',
      result,
      finiteInfo: info,
      liveSnapshot: null,
      events: result?.events ?? prev.events,
    }));
  }, []);

  const cancelRun = useCallback(() => {
    const r = runnerRef.current;
    if (r) {
      r.handle.cancel();
      let guard = 0;
      while (guard++ < 1_000_000) {
        if (r.handle.next().done) break;
      }
      const result = r.getResult();
      const info = r.getFiniteInfo();
      runnerRef.current = null;
      setStepping(false);
      setRun((prev) => ({
        ...prev,
        status: 'cancelled',
        result,
        finiteInfo: info,
        liveSnapshot: null,
        events: result?.events ?? prev.events,
      }));
    } else {
      setStepping(false);
      setRun((prev) => (prev.status === 'running' ? { ...prev, status: 'cancelled' } : prev));
    }
  }, []);

  // ---- 高亮联动 ----

  const selectProduction = useCallback(
    (productionId: string | null, nodeId: number | null = null) => {
      if (!productionId) {
        setHighlight({ productionId: null, nodeId: null, ranges: [] });
        return;
      }
      const ranges: [number, number][] = [];
      const pool = run.result ?? run.liveSnapshot;
      if (pool) {
        for (const n of pool.nodes) {
          if (n.kind === 'packed' && n.productionId === productionId) {
            const owner = pool.nodes[n.ownerSymbolId];
            if (owner && owner.kind === 'symbol') ranges.push([owner.start, owner.end]);
          }
        }
      }
      setHighlight({ productionId, nodeId, ranges });
    },
    [run],
  );

  // ---- 有限树展开 ----

  const currentTreeCount = run.result?.finiteTreeCount ?? 0n;

  const expandRank = useCallback(
    (rank: bigint) => {
      if (!run.result || run.result.rootId === null || !run.finiteInfo || !tokenize.ok) {
        setExtraction(null);
        return;
      }
      if (rank < 0n || rank >= run.result.finiteTreeCount) {
        setExtraction(null);
        return;
      }
      setExtraction(unrankTree(run.result.rootId, run.result.nodes, rank, run.finiteInfo, tokenize.tokens));
    },
    [run, tokenize],
  );

  useEffect(() => {
    if (run.result && run.result.rootId !== null && run.result.finiteTreeCount > 0n) {
      try {
        const r = BigInt(rankText || '0');
        expandRank(r);
      } catch {
        setExtraction(null);
      }
    } else {
      setExtraction(null);
    }
  }, [run.result, run.finiteInfo, rankText, expandRank]);

  // ---- IndexedDB 持久化 ----

  const refreshHistory = useCallback(async () => {
    try {
      setHistory(await experimentsDB.list());
    } catch {
      setHistory([]);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    experimentsDB
      .list()
      .then((rows) => {
        if (alive) setHistory(rows);
      })
      .catch(() => {
        if (alive) setHistory([]);
      });
    experimentsDB
      .listAllRuns()
      .then((rows) => {
        if (alive) setStoredRuns(rows);
      })
      .catch(() => {
        if (alive) setStoredRuns([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  const saveExperiment = useCallback(async () => {
    const rec: ExperimentRecord = {
      id: experimentId,
      name: experimentName,
      draft,
      input,
      draftVersion,
      inputVersion,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await experimentsDB.put(rec);
    await refreshHistory();
    setSaveMessage(`实验 “${experimentName}” 已存入 IndexedDB（${rec.updatedAt.slice(11, 19)}）`);
  }, [experimentId, experimentName, draft, input, draftVersion, inputVersion, refreshHistory]);

  const saveCurrentRun = useCallback(async () => {
    if (!run.result || !run.grammarSnapshot) {
      setSaveMessage('当前没有可保存的已完成/已停止运行');
      return;
    }
    const id = `run-${run.runId}-${Date.now().toString(36)}`;
    const stored: StoredRun = {
      id,
      experimentId,
      createdAt: new Date().toISOString(),
      draftVersion: run.runDraftVersion,
      inputVersion: run.runInputVersion,
      draftSnapshot: draft,
      inputSnapshot: run.inputSnapshot,
      grammarSnapshot: run.grammarSnapshot,
      result: run.result,
    };
    await experimentsDB.saveRun(stored);
    setSavedRunIds((prev) => [...prev, id]);
    setStoredRuns(await experimentsDB.listAllRuns());
    setSaveMessage(`运行留档已保存（绑定输入 ${run.inputSnapshot.length} 个 UTF-16 码元，不会回填新文本）`);
  }, [run, experimentId]);

  /** 恢复留档：用留档自带的文法/输入快照复位版本，并还原其森林（不重放旧任务到新文本） */
  const restoreRun = useCallback(
    async (runId: string) => {
      const stored = await experimentsDB.loadRun(runId);
      if (!stored) {
        setSaveMessage('该运行留档已不存在');
        return;
      }
      const mySeq = ++runSeq.current;
      runnerRef.current = null;
      setStepping(false);
      setDraftState(stored.draftSnapshot);
      setDraftVersion(stored.draftVersion);
      setInputState(stored.inputSnapshot);
      setInputVersion(stored.inputVersion);
      const finiteInfo =
        stored.result.rootId !== null ? computeFiniteInfo(stored.result.nodes) : null;
      setRun({
        runId: mySeq,
        runDraftVersion: stored.draftVersion,
        runInputVersion: stored.inputVersion,
        inputSnapshot: stored.inputSnapshot,
        draftFingerprint: stored.grammarSnapshot.draftFingerprint,
        status: stored.result.status,
        events: stored.result.events,
        liveSnapshot: null,
        result: stored.result,
        finiteInfo,
        grammarSnapshot: stored.grammarSnapshot,
      });
      setExtraction(null);
      setRankText('0');
      setHighlight({ productionId: null, nodeId: null, ranges: [] });
      setSaveMessage(`已恢复运行留档 ${runId}：文法与输入均复位为该任务启动时的快照`);
    },
    [],
  );

  return {
    experimentId,
    experimentName,
    setExperimentName,
    draft,
    setDraft,
    input,
    setInput,
    draftVersion,
    inputVersion,
    budgetLimit,
    setBudgetLimit,
    compiled,
    tokenize,
    tokens,
    run,
    stale,
    stepping,
    highlight,
    selectProduction,
    rankText,
    setRankText,
    extraction,
    currentTreeCount,
    runFull,
    startStepping,
    stepOnce,
    drainToEnd,
    cancelRun,
    discardRun,
    loadSample,
    history,
    refreshHistory,
    storedRuns,
    restoreRun,
    saveExperiment,
    saveCurrentRun,
    savedRunIds,
    saveMessage,
  };
}

export type Workbench = ReturnType<typeof useWorkbench>;
