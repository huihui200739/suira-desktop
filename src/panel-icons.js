'use strict';

// Loaded only by the panel. Action IDs are IPC keys, not additional drawing names.
window.SuiraPanelIcons = (() => {
  const local = window.suiraIcons.createSet({
    calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 11h18m-12 4h2m4 0h2"/>',
    markdown: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M5 16V8l3 4 3-4v8m6-8v8m-3-3 3 3 3-3"/>',
    voice: '<rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5v3.5m-4 0h8"/>',
    'text-clean': '<path d="M4 6h16M4 11h11M4 16h8m3-2 5 5m0-5-5 5"/>',
    island: '<path d="M4 15h16l1 5H3zM12 3v10m-4-4 4 4 4-4"/>',
    shelf: '<rect x="3" y="5" width="18" height="15" rx="3"/><path d="M3 13h5l2 3h4l2-3h5M8 5V3h8v2"/>',
    library: '<rect x="3" y="4" width="5" height="16" rx="1"/><rect x="10" y="4" width="5" height="16" rx="1"/><path d="m17 5 4 14M4 8h3m4 0h3"/>',
    desktop: '<rect x="3.5" y="4.5" width="17" height="12" rx="2.2"/><path d="M9.5 20.5h5"/><path d="M12 16.5v4"/>',
    lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2.8"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/><path d="M12 14.2v2"/>',
    note: '<path d="M5 5.8A1.8 1.8 0 0 1 6.8 4h10.4A1.8 1.8 0 0 1 19 5.8v7.2L13.2 19H6.8A1.8 1.8 0 0 1 5 17.2z"/><path d="M18.8 13.4h-3.9a1.7 1.7 0 0 0-1.7 1.7v3.7"/><path d="M8.6 9h6.8"/>',
    recorder: '<rect x="3" y="6.5" width="13" height="11" rx="2.5"/><path d="m16 10.2 5-3v9.6l-5-3z"/><circle cx="9.5" cy="12" r="2.2"/>',
    'lan-share': '<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.4"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1.4"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1.4"/><path d="M14 17.5h6.5m-2.5-2.5 2.5 2.5-2.5 2.5"/>',
    app: '<rect x="4" y="4" width="7" height="7" rx="1.8"/><rect x="13" y="4" width="7" height="7" rx="1.8"/><rect x="4" y="13" width="7" height="7" rx="1.8"/><path d="M16.5 13.5v6M13.5 16.5h6"/>',
    url: '<circle cx="12" cy="12" r="8"/><path d="M4 12h16"/><path d="M12 4a12.4 12.4 0 0 1 0 16M12 4a12.4 12.4 0 0 0 0 16"/>',
    file: '<path d="M6 4.8A1.8 1.8 0 0 1 7.8 3h6L19 8.2v10A1.8 1.8 0 0 1 17.2 20H7.8A1.8 1.8 0 0 1 6 18.2z"/><path d="M13.5 3v5.5H19"/>',
  }, 'app');
  const actions = Object.freeze({
    'capture-translate': window.suiraIcons.svg('capture_translate'),
    collect: window.suiraIcons.svg('collect'),
    'collect-capture': window.suiraIcons.svg('collect_capture'),
    'collect-session': window.suiraIcons.svg('collect_session'),
    'desktop-icons': window.suiraIcons.svg('grid'),
    stepshot: window.suiraIcons.svg('steps'),
    agents: window.suiraIcons.svg('sparkle'),
    quick: window.suiraIcons.svg('keyboard'),
    trail: window.suiraIcons.svg('history'),
    calendar: local('calendar'),
    markdown: local('markdown'),
    'long-capture': window.suiraIcons.svg('long'),
    'edit-image': window.suiraIcons.svg('image'),
    capture: window.suiraIcons.svg('capture'),
    annotate: window.suiraIcons.svg('pen'),
    ocr: window.suiraIcons.svg('ocr'),
    translate: window.suiraIcons.svg('translate'),
    voice: local('voice'),
    pin: window.suiraIcons.svg('pin'),
    clipboard: window.suiraIcons.svg('paste'),
    'text-clean': local('text-clean'),
    island: local('island'),
    shelf: local('shelf'),
    library: local('library'),
    settings: window.suiraIcons.svg('settings'),
    desktop: local('desktop'),
    lock: local('lock'),
    note: local('note'),
    recorder: local('recorder'),
    'lan-share': local('lan-share'),
  });
  const bindings = Object.freeze({
    app: local('app'),
    folder: window.suiraIcons.svg('folder'),
    url: local('url'),
    file: local('file'),
    tools: window.suiraIcons.svg('grid'),
    recipe: actions.shelf
  });
  function line(id, custom = false) {
    const table = custom ? bindings : actions;
    return Object.hasOwn(table, id) ? table[id] : bindings.app;
  }
  function artwork(id, custom = false) {
    try {
      return window.SuiraToolArt?.render(id) || line(id, custom);
    } catch {
      return line(id, custom);
    }
  }

  // Search recipes dispatch through a different action ID from the matching key.
  function commandGlyph(entry) {
    if (entry.kind === 'task') return actions.shelf;
    if (entry.kind === 'content') return entry.contentKind === 'image' ? actions['edit-image'] : actions.note;
    const action = String(entry.action || '').replace(/^navigate:/, '');
    if (action === 'recipe:clean-text') return actions['text-clean'];
    if (action === 'recipe:capture-to-clean-text') return actions.ocr;
    return line(action);
  }

  return Object.freeze({ bindings, line, artwork, commandGlyph });
})();
