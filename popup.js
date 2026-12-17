const $ = s => document.querySelector(s);
const say = (text, n = 0) => {
  $('#msg').textContent = text;
  document.querySelectorAll('#px i').forEach((p, i) => p.classList.toggle('on', i < n));
};
const run = async (tabId, func, args = [], world = 'ISOLATED') =>
  (await chrome.scripting.executeScript({ target: { tabId }, func, args, world }))[0].result;

// Runs in the page: one-time choice of the area to screenshot
function picker() {
  if (window.__pick) return;
  window.__pick = true;
  let el;
  const tip = document.createElement('div');
  tip.textContent = 'Hover the puzzle, press ↑ to widen the box, click to save';
  tip.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;background:#141a2a;color:#fff;padding:10px 16px;border-radius:8px;font:14px system-ui;pointer-events:none';
  document.body.append(tip);
  const mark = n => { if (el) el.style.outline = ''; el = n; el.style.outline = '3px solid #ffd43b'; };
  const stop = e => { e.preventDefault(); e.stopPropagation(); };
  const over = e => mark(e.target);
  const key = e => { if (e.key === 'ArrowUp' && el?.parentElement) { stop(e); mark(el.parentElement); } };
  const click = e => {
    stop(e);
    if (!el) mark(e.target);
    const parts = [];
    let n = el;
    while (n && n !== document.body && !n.id) {
      const same = [...n.parentElement.children].filter(c => c.tagName === n.tagName);
      parts.unshift(`${n.tagName.toLowerCase()}:nth-of-type(${same.indexOf(n) + 1})`);
      n = n.parentElement;
    }
    parts.unshift(n?.id ? '#' + CSS.escape(n.id) : 'body');
    el.style.outline = '';
    tip.remove();
    window.__pick = false;
    document.removeEventListener('mouseover', over, true);
    document.removeEventListener('keydown', key, true);
    document.removeEventListener('click', click, true);
    chrome.storage.local.set({ selector: parts.join(' > ') });
    alert('Saved. Click the extension again to commit.');
  };
  document.addEventListener('mouseover', over, true);
  document.addEventListener('keydown', key, true);
  document.addEventListener('click', click, true);
}

function locate(selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  return new Promise(done => setTimeout(() => {
    const b = el.getBoundingClientRect();
    done({ x: b.x, y: b.y, w: b.width, h: b.height, vw: innerWidth, vh: innerHeight,
      num: document.body.innerText.match(/pydle\s*#\s*(\d+)/i)?.[1] });
  }, 250));
}

// Runs in the page's own JS world so it can reach the code editor
function readCode() {
  const q = s => document.querySelector(s);
  const cm = q('.cm-content');
  return window.monaco?.editor.getEditors?.()[0]?.getValue()
    || window.monaco?.editor.getModels()[0]?.getValue()
    || (cm?.cmView || cm?.cmTile)?.view?.state.doc.toString()
    || q('.CodeMirror')?.CodeMirror?.getValue()
    || q('.ace_editor')?.env?.editor.getValue()
    || (cm && [...cm.querySelectorAll('.cm-line')].map(l => l.textContent).join('\n'))
    || q('textarea:not(.inputarea):not(.ace_text-input)')?.value
    || '';
}

async function screenshot(tab, r) {
  const img = new Image();
  img.src = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  await img.decode();
  const s = img.width / r.vw;
  const x = Math.max(r.x, 0), y = Math.max(r.y, 0);
  const w = Math.min(r.x + r.w, r.vw) - x, h = Math.min(r.y + r.h, r.vh) - y;
  const c = document.createElement('canvas');
  c.width = w * s;
  c.height = h * s;
  c.getContext('2d').drawImage(img, x * s, y * s, w * s, h * s, 0, 0, c.width, c.height);
  return c.toDataURL('image/png').split(',')[1];
}

// Git Data API: three files, exactly one commit
async function commit({ repo, token }, name, code, png, url) {
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method, cache: 'no-store',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      body: body && JSON.stringify(body)
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${json.message}`);
    return json;
  };
  const { default_branch: branch } = await api('');
  const head = (await api(`/git/ref/heads/${branch}`)).object.sha;
  const base = (await api(`/git/commits/${head}`)).tree.sha;
  const blob = await api('/git/blobs', 'POST', { content: png, encoding: 'base64' });
  const file = (f, data) => ({ path: `puzzles/${name}/${f}`, mode: '100644', type: 'blob', ...data });
  const F = '```';
  const readme = `# ${name}\n\n![Puzzle](puzzle.png)\n\n## Solution ([solution.py](solution.py))\n\n${F}python\n${code}\n${F}\n\n[Play Pydle](${url})\n`;
  const tree = await api('/git/trees', 'POST', { base_tree: base, tree: [
    file('puzzle.png', { sha: blob.sha }),
    file('solution.py', { content: code + '\n' }),
    file('README.md', { content: readme })
  ] });
  const made = await api('/git/commits', 'POST', { message: `Solve ${name}`, tree: tree.sha, parents: [head] });
  await api(`/git/refs/heads/${branch}`, 'PATCH', { sha: made.sha });
  return made.html_url;
}

async function main(pasted) {
  try {
    const cfg = await chrome.storage.local.get(['repo', 'token', 'selector']);
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const onPydle = /^https:\/\/(www\.)?pydle\.net\//.test(tab.url);
    if (!onPydle || !cfg.repo || !cfg.token) {
      $('#setup').hidden = false;
      $('#repo').value = cfg.repo || '';
      $('#token').value = cfg.token || '';
      return say(onPydle ? 'Add your repo and token.' : 'Open pydle.net, then click the icon.');
    }
    say('Finding the puzzle', 1);
    const r = cfg.selector && await run(tab.id, locate, [cfg.selector]);
    if (!r || !r.w) {
      await run(tab.id, picker);
      return window.close();
    }
    const code = (pasted || await run(tab.id, readCode, [], 'MAIN')).trimEnd();
    if (!code) {
      $('#paste').hidden = false;
      return say("Couldn't read your code. Paste it below.", 1);
    }
    say('Taking the screenshot', 2);
    const png = await screenshot(tab, r);
    say('Committing', 4);
    const name = r.num ? `pydle-${r.num.padStart(3, '0')}` : new Date().toLocaleDateString('en-CA');
    $('#link').href = await commit(cfg, name, code, png, tab.url);
    $('#link').hidden = false;
    $('#paste').hidden = true;
    say(`Committed ${name} (${code.split('\n').length} lines of code)`, 6);
  } catch (e) {
    $('#setup').hidden = false;
    say(e.message);
  }
}

$('#save').onclick = async () => {
  const repo = $('#repo').value.trim().replace(/^https:\/\/github\.com\/|\.git$|\/$/g, '');
  await chrome.storage.local.set({ repo, token: $('#token').value.trim() });
  $('#setup').hidden = true;
  main();
};
$('#send').onclick = () => main($('#code').value);
$('#repick').onclick = async () => {
  await chrome.storage.local.remove('selector');
  main();
};
chrome.storage.local.get(['repo', 'token']).then(c => { $('#repo').value = c.repo || ''; $('#token').value = c.token || ''; main(); });

let taps = 0;
$('#px').onclick = () => {
  if (++taps !== 6) return;
  document.querySelectorAll('#px i').forEach((p, i) => {
    p.textContent = 'emkayy'[i];
    p.style.cssText = 'background:#ffd43b;color:#141a2a;font:bold 11px/14px monospace;text-align:center';
  });
};

console.log('%cWhy you reading my code for, huh??', 'color:#FF0000;font-size:16px');
