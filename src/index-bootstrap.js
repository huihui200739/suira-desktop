'use strict';
const tool = new URLSearchParams(location.search).get('tool');
if (['calendar', 'markdown'].includes(tool)) {
  document.documentElement.classList.add('tool-window');
  document.documentElement.dataset.tool = tool;
} else if (tool === 'settings') {
  document.documentElement.classList.add('workbench', 'settings-window');
  document.documentElement.dataset.tool = 'settings';
} else {
  document.documentElement.classList.add('workbench');
}
