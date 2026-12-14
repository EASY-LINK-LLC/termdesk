import './feedback.css';

export type TipTone = 'success' | 'info' | 'warning' | 'error';
export const tipDuration = { success: 2000, info: 3000, warning: 4000, error: 6000 };

const circle = '<circle cx="12" cy="12" r="11"/>';
export const tipIcons = {
  success: circle + '<path d="m7 12 3.5 3.5L17 9"/>',
  info: circle + '<path d="M12 11v6m0-10h0"/>',
  warning: '<path d="M10 4a2.3 2.3 0 0 1 4 0l9 15a2 2 0 0 1-2 3H3a2 2 0 0 1-2-3Z"/><path d="M12 9v5m0 4h0"/>',
  error: circle + '<path d="M12 7v6m0 4h0"/>',
};

// Resume with the time remaining when the pointer entered the tip.
export function tipTimer(duration: number, dismiss: () => void) {
  let remaining = duration;
  let started = performance.now();
  let timer = setTimeout(dismiss, remaining);
  let paused = false;
  return {
    pause() {
      if (paused) return;
      paused = true;
      clearTimeout(timer);
      remaining = Math.max(0, remaining - (performance.now() - started));
    },
    resume() {
      if (!paused) return;
      paused = false;
      started = performance.now();
      timer = setTimeout(dismiss, remaining);
    },
    cancel() { clearTimeout(timer); },
  };
}

interface TipOptions {
  until?: number;
  host?: HTMLElement;
  id?: string;
  lock?: boolean;
}

let currentTip: { node: HTMLElement; dismiss: () => void } | undefined;

export function clearTip() {
  currentTip?.dismiss();
}

export function clearLockTip() {
  if (currentTip?.node.classList.contains('lock-tip')) clearTip();
}

export function showLockTip(host: HTMLElement, message: string) {
  const warning = /^(请(?:先)?插入|未检测到|当前没有匹配|请输入|主密码(?:长度)?须为|操作过于频繁)/.test(message);
  showTip(message, warning ? 'warning' : 'error', { host, lock: true });
}

export function showTip(message: string, tone: TipTone = 'success', options: TipOptions = {}) {
  const host = options.host ?? document.querySelector<HTMLElement>('dialog:modal') ?? document.body;
  if (!message || !host.isConnected) return;
  clearTip();

  // A manual popover stays above the dialog without moving focus or changing layout.
  const node = document.createElement('div');
  node.popover = 'manual';
  node.className = options.lock ? 'feedback-tip lock-tip' : 'feedback-tip';
  if (options.id) node.id = options.id;
  node.dataset.tone = tone;
  node.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  node.setAttribute('aria-atomic', 'true');
  node.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24">' + tipIcons[tone] + '</svg>';
  const label = document.createElement('span');
  const until = options.until;
  function updateLabel() {
    if (!until) { label.textContent = message; return; }
    const remaining = until - Date.now();
    if (remaining <= 0) { dismiss(); return; }
    label.textContent = message + '，请等待 ' + Math.ceil(remaining / 1000) + ' 秒。';
    tick = window.setTimeout(updateLabel, (remaining - 1) % 1000 + 1);
  }
  node.append(label);
  host.append(node);
  node.showPopover();

  function dismiss() {
    if (currentTip?.node !== node) return;
    currentTip = undefined;
    timer?.cancel();
    window.clearTimeout(tick);
    window.removeEventListener('keydown', escape, true);
    host.removeEventListener('close', dismiss);
    node.remove();
  }
  function escape(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.isComposing) return;
    if (node.matches(':popover-open')) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    dismiss();
  }
  let tick: number | undefined;
  // The preparation deadline keeps running even while the pointer is over the tip.
  const timer = until ? undefined : tipTimer(tipDuration[tone], dismiss);
  currentTip = { node, dismiss };
  if (timer) {
    node.onpointerenter = timer.pause;
    node.onpointerleave = timer.resume;
  }
  // A click on a tip must not count as an outside click on the underlying dialog.
  node.onpointerdown = event => {
    event.preventDefault();
    event.stopPropagation();
  };
  node.onclick = event => {
    event.stopPropagation();
    dismiss();
  };
  node.ontoggle = () => { if (!node.matches(':popover-open')) dismiss(); };
  window.addEventListener('keydown', escape, true);
  host.addEventListener('close', dismiss);
  updateLabel();
  return dismiss;
}
