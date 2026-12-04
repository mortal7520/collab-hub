export function bindStudioTabs({ $, $$ }, { selector, datasetKey, panePrefix, tabs }) {
  $$(selector).forEach((button) => button.addEventListener('click', () => {
    const tab = button.dataset[datasetKey];
    $$(selector).forEach((item) => item.classList.toggle('active', item === button));
    for (const key of tabs) {
      const pane = $(panePrefix + key);
      if (pane) pane.classList.toggle('active', key === tab);
    }
  }));
}

export function renderPlainDiff(container, text) {
  container.textContent = '';
  const lines = String(text || '').split('\n');
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const row = document.createElement('div');
    const cls = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') ? 'diff-file'
      : (line.startsWith('@@') ? 'diff-hunk' : (line.startsWith('+') ? 'diff-add' : (line.startsWith('-') ? 'diff-del' : 'diff-ctx')));
    row.className = `diff-line ${cls}`;
    row.textContent = line || ' ';
    frag.append(row);
  }
  container.append(frag);
}
