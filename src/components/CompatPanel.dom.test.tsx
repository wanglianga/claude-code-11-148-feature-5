// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../App';

function flush(ms = 0) {
  return act(
    () =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
  );
}

async function waitForText(el: HTMLElement, needle: string, timeoutMs = 8000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((el.textContent ?? '').includes(needle)) return true;
    await flush(50);
  }
  return (el.textContent ?? '').includes(needle);
}

function setTextArea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('兼容导出面板（浏览器内真实交互）', () => {
  it('默认 Catalan 稿一键生成完整兼容包与有限域报告，且不回写编辑文法；改原文法立即撤资格', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    await act(async () => {
      root.render(<App />);
    });
    await flush(20);

    const editor = el.querySelector('[data-testid="grammar-editor"]') as HTMLTextAreaElement;
    const originalDraft = editor.value;
    expect(originalDraft).toContain('S -> S S');

    const genBtn = el.querySelector('[data-testid="compat-generate-btn"]') as HTMLButtonElement;
    expect(genBtn.disabled).toBe(false);
    await act(async () => {
      genBtn.click();
    });

    // 生成 + 验证（默认字母表仅 {a}，长度≤6 域很小）
    const ok = await waitForText(el, 'pass-domain-limited');
    expect(ok).toBe(true);
    const text = () => el.textContent ?? '';
    expect(text()).toContain('新规则数');
    expect(text()).toContain('独立消费器结构 通过');
    // 回映演示区与阶段说明存在
    expect(el.querySelector('[data-testid="compat-panel"]')).toBeTruthy();
    expect(text()).toContain('转换阶段与保持语言说明');

    // 导出过程绝不修改原编辑文法
    expect(editor.value).toBe(originalDraft);

    // 在编辑器里改一条规则 => 指纹变化 => 旧包完整资格撤销横幅
    setTextArea(editor, originalDraft + '\n#extra S -> "b"\n');
    await flush(30);
    expect(el.querySelector('[data-testid="compat-revoked-banner"]')).toBeTruthy();
    expect(text()).toContain('完整兼容资格已立即撤销');

    await act(async () => {
      root.unmount();
    });
    el.remove();
  });
});
