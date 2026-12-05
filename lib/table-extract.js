'use strict';

/**
 * 结构化视觉提取引擎（Visual-to-Structure）
 *
 * 将带坐标的 OCR 词块/行块数组（兼容归一化 0..1 坐标与像素坐标）重建为：
 * 1. 二维表格矩阵（精确聚类行列、还原空缺单元格、计算表格置信度 isTable）
 *    - TSV（Excel / 飞书直粘分列）
 *    - HTML <table>（含严格防 XSS 转义，配合剪贴板 text+html 实现 Excel/Word/Notion 100% 真表格粘贴）
 *    - GFM Markdown 表格（含管道符与换行转义）
 * 2. 代码缩进结构还原（根据每行起始 X 坐标相对最左基线与平均字宽自动推算 2/4 空格缩进）
 */

function median(values, fallback = 0) {
  const sorted = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!sorted.length) return fallback;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isCjk(ch) {
  return /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(String(ch || ''));
}

function visualCharLength(text) {
  let len = 0;
  for (const ch of String(text || '')) {
    len += isCjk(ch) ? 2 : 1;
  }
  return Math.max(1, len);
}

function joinTokens(prevText, nextText) {
  const a = String(prevText || '');
  const b = String(nextText || '');
  if (!a) return b;
  if (!b) return a;
  const last = a[a.length - 1];
  const first = b[0];
  if (isCjk(last) && isCjk(first)) return a + b;
  return `${a} ${b}`;
}

/**
 * 规范化 OCR 坐标块；如果行块自带 word 级子坐标且行内存在明显列间隔，则拆解为更细粒度的词块。
 */
function normalizeBoxes(rawBoxes, { expandWords = true } = {}) {
  if (!Array.isArray(rawBoxes)) return [];
  const out = [];
  for (const item of rawBoxes) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text || '').replace(/\r?\n/g, ' ').trim();
    if (!text) continue;
    const x = Number(item.x);
    const y = Number(item.y);
    const w = Number(item.w);
    const h = Number(item.h);
    if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;

    if (expandWords && Array.isArray(item.words) && item.words.length > 1) {
      let expanded = 0;
      for (const word of item.words) {
        const start = Number(word?.start);
        const end = Number(word?.end);
        const wx = Number(word?.x);
        const wy = Number(word?.y);
        const ww = Number(word?.w);
        const wh = Number(word?.h);
        if (![wx, wy, ww, wh].every(Number.isFinite) || ww <= 0 || wh <= 0) continue;
        const wText = typeof word.text === 'string' ? word.text.trim()
          : Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= text.length ? text.slice(start, end).trim() : '';
        if (!wText) continue;
        out.push({
          text: wText,
          x: wx,
          y: wy,
          w: ww,
          h: wh,
          x1: wx + ww,
          y1: wy + wh,
          cx: wx + ww / 2,
          cy: wy + wh / 2
        });
        expanded += 1;
      }
      if (expanded > 0) continue;
    }

    out.push({
      text,
      x,
      y,
      w,
      h,
      x1: x + w,
      y1: y + h,
      cx: x + w / 2,
      cy: y + h / 2
    });
  }
  return out;
}

function estimateCharWidth(boxes, medianH) {
  const samples = [];
  for (const b of boxes) {
    const vlen = visualCharLength(b.text);
    if (vlen >= 2 && b.w > 0) {
      const cw = b.w / vlen;
      // 过滤极端宽高比（如误识别噪点）
      if (cw >= medianH * 0.18 && cw <= medianH * 1.4) {
        samples.push(cw);
      }
    }
  }
  return median(samples, medianH * 0.52);
}

/**
 * 按 Y 轴中心投影与行高容差聚类行（Rows）。
 */
function clusterRows(boxes) {
  if (!boxes.length) return { rows: [], medianH: 0 };
  const medianH = median(boxes.map((b) => b.h), 12);
  const sorted = [...boxes].sort((a, b) => a.cy - b.cy || a.x - b.x);
  const rows = [];

  for (const box of sorted) {
    let bestRow = null;
    let bestDist = Infinity;
    for (const row of rows) {
      const rowTol = Math.max(medianH * 0.55, Math.min(box.h, row.avgH) * 0.55);
      const dist = Math.abs(box.cy - row.cy);
      const overlapY = Math.min(box.y1, row.maxY) - Math.max(box.y, row.minY);
      const overlapRatio = overlapY / Math.max(1e-6, Math.min(box.h, row.avgH));
      if ((dist <= rowTol || overlapRatio >= 0.45) && dist < bestDist) {
        bestDist = dist;
        bestRow = row;
      }
    }
    if (bestRow) {
      bestRow.boxes.push(box);
      const n = bestRow.boxes.length;
      bestRow.cy = ((bestRow.cy * (n - 1)) + box.cy) / n;
      bestRow.avgH = ((bestRow.avgH * (n - 1)) + box.h) / n;
      bestRow.minY = Math.min(bestRow.minY, box.y);
      bestRow.maxY = Math.max(bestRow.maxY, box.y1);
    } else {
      rows.push({
        cy: box.cy,
        avgH: box.h,
        minY: box.y,
        maxY: box.y1,
        boxes: [box]
      });
    }
  }

  rows.sort((a, b) => a.cy - b.cy);
  for (const row of rows) {
    row.boxes.sort((a, b) => a.x - b.x || a.y - b.y);
  }
  return { rows, medianH };
}

/**
 * 合并同一行内紧邻词块为单元格跨度（避免把同一单元格内的英文短语拆成多列）。
 */
function mergeRowToCells(rowBoxes, charWidth, medianH, mergeFactor = 1.65) {
  if (!rowBoxes.length) return [];
  const gapLimit = Math.max(charWidth * mergeFactor, medianH * 0.6);
  const cells = [];
  for (const box of rowBoxes) {
    const prev = cells[cells.length - 1];
    if (prev && (box.x - prev.x1) <= gapLimit) {
      prev.text = joinTokens(prev.text, box.text);
      prev.x = Math.min(prev.x, box.x);
      prev.y = Math.min(prev.y, box.y);
      prev.x1 = Math.max(prev.x1, box.x1);
      prev.y1 = Math.max(prev.y1, box.y1);
      prev.w = prev.x1 - prev.x;
      prev.h = prev.y1 - prev.y;
      prev.cx = (prev.x + prev.x1) / 2;
      prev.cy = (prev.y + prev.y1) / 2;
    } else {
      cells.push({ ...box });
    }
  }
  return cells;
}

/**
 * 表格结构识别与重建：
 * - 行聚类 + 单元格合并 + 跨行 X 轴区间重叠/左对齐列聚类
 * - 严格保证同一行内不同单元格永不错误坍缩到同一列
 * - 精准保留空缺单元格为 ""
 */
function extractStructuredTable(rawBoxes, options = {}) {
  const boxes = normalizeBoxes(rawBoxes, { expandWords: options.expandWords !== false });
  if (!boxes.length) {
    return {
      isTable: false,
      confidence: 0,
      rowCount: 0,
      colCount: 0,
      rows: [],
      columns: []
    };
  }

  const { rows: clusteredRows, medianH } = clusterRows(boxes);
  const charWidth = estimateCharWidth(boxes, medianH);
  const mergeFactor = Number.isFinite(options.cellMergeFactor) ? options.cellMergeFactor : 1.65;
  const cellRows = clusteredRows.map((row) => mergeRowToCells(row.boxes, charWidth, medianH, mergeFactor));

  const alignTol = Math.max(charWidth * 1.9, medianH * 0.85);
  const columns = [];

  // 先按单元格数量最多的行（通常是表头或完整数据行）建立主列锚点，再依次归并稀疏行
  const rowOrder = cellRows
    .map((cells, rowIdx) => ({ rowIdx, count: cells.length }))
    .sort((a, b) => b.count - a.count || a.rowIdx - b.rowIdx);

  for (const { rowIdx } of rowOrder) {
    const cells = cellRows[rowIdx];
    for (const cell of cells) {
      let bestCol = null;
      let bestScore = -Infinity;

      for (const col of columns) {
        if (col.rowIndices.has(rowIdx)) continue;
        const overlap = Math.min(cell.x1, col.maxX) - Math.max(cell.x, col.minX);
        const minW = Math.max(1e-6, Math.min(cell.w, col.maxX - col.minX));
        const overlapRatio = overlap / minW;
        const leftDiff = Math.abs(cell.x - col.leftMean);
        const rightDiff = Math.abs(cell.x1 - col.rightMean);
        const centerDiff = Math.abs(cell.cx - col.centerMean);
        const minEdgeDiff = Math.min(leftDiff, rightDiff, centerDiff);

        // 兼容左对齐、右对齐（数字列）、居中对齐与区间重叠
        const matches = overlap > 0
          ? (overlapRatio >= 0.15 || minEdgeDiff <= alignTol)
          : (minEdgeDiff <= alignTol);
        if (!matches) continue;

        const score = (overlap > 0 ? 100 + overlapRatio * 50 : 0) - minEdgeDiff;
        if (score > bestScore) {
          bestScore = score;
          bestCol = col;
        }
      }

      if (bestCol) {
        bestCol.cells.push({ rowIdx, cell });
        bestCol.rowIndices.add(rowIdx);
        const n = bestCol.cells.length;
        bestCol.minX = Math.min(bestCol.minX, cell.x);
        bestCol.maxX = Math.max(bestCol.maxX, cell.x1);
        bestCol.leftMean = ((bestCol.leftMean * (n - 1)) + cell.x) / n;
        bestCol.rightMean = ((bestCol.rightMean * (n - 1)) + cell.x1) / n;
        bestCol.centerMean = ((bestCol.centerMean * (n - 1)) + cell.cx) / n;
      } else {
        columns.push({
          minX: cell.x,
          maxX: cell.x1,
          leftMean: cell.x,
          rightMean: cell.x1,
          centerMean: cell.cx,
          rowIndices: new Set([rowIdx]),
          cells: [{ rowIdx, cell }]
        });
      }
    }
  }

  columns.sort((a, b) => a.leftMean - b.leftMean || a.minX - b.minX);

  const rowCount = cellRows.length;
  const colCount = columns.length;
  const grid = Array.from({ length: rowCount }, () => Array(colCount).fill(''));

  for (let colIdx = 0; colIdx < colCount; colIdx += 1) {
    for (const { rowIdx, cell } of columns[colIdx].cells) {
      grid[rowIdx][colIdx] = grid[rowIdx][colIdx]
        ? joinTokens(grid[rowIdx][colIdx], cell.text)
        : cell.text;
    }
  }

  // 计算表格特征与置信度
  const multiCellRows = grid.filter((r) => r.filter(Boolean).length >= 2).length;
  const alignedCols = columns.filter((c) => c.rowIndices.size >= 2).length;
  const nonEmptyCells = grid.reduce((sum, r) => sum + r.filter(Boolean).length, 0);
  const fillRatio = (rowCount > 0 && colCount > 0) ? nonEmptyCells / (rowCount * colCount) : 0;
  const multiRowRatio = rowCount > 0 ? multiCellRows / rowCount : 0;
  const alignedColRatio = colCount > 0 ? alignedCols / colCount : 0;

  const isTable = rowCount >= 2 && colCount >= 2 && multiCellRows >= 2 && alignedCols >= 2;
  const rawConfidence = isTable
    ? (0.35 * alignedColRatio + 0.35 * multiRowRatio + 0.30 * Math.min(1, fillRatio * 1.15))
    : Math.min(0.45, 0.2 * alignedColRatio + 0.2 * multiRowRatio);
  const confidence = Number(Math.max(0, Math.min(1, rawConfidence)).toFixed(3));

  return {
    isTable,
    confidence,
    rowCount,
    colCount,
    rows: grid,
    columns: columns.map((c) => ({
      minX: c.minX,
      maxX: c.maxX,
      leftMean: c.leftMean,
      count: c.cells.length
    }))
  };
}

/* ---------- 多格式表格导出器 ---------- */

function tableRowsOf(table) {
  const rows = Array.isArray(table) ? table : (Array.isArray(table?.rows) ? table.rows : []);
  if (!rows.length) return [];
  const colCount = Math.max(...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 0);
  if (!colCount) return [];
  return rows.map((r) => {
    const arr = Array.isArray(r) ? r : [];
    const normalized = [];
    for (let i = 0; i < colCount; i += 1) {
      normalized.push(String(arr[i] ?? '').replace(/[\r\n]+/g, ' ').trim());
    }
    return normalized;
  });
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeMarkdownCell(text) {
  return String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[&<>]/g, escapeHtml)
    .replace(/\|/g, '\\|')
    .trim();
}

/**
 * 导出 TSV（供 Excel / 飞书表格 / Google Sheets 直接分列粘贴）。
 */
function spreadsheetCell(text) {
  const value = String(text).replace(/[\t\r\n]+/g, ' ');
  return /^[\s\u200b\uFEFF]*[=+@-]/.test(value) && !/^[+-]?\d+(?:[.,]\d+)?%?$/.test(value.trim()) ? `'${value}` : value;
}

function toTsv(table) {
  const rows = tableRowsOf(table);
  if (!rows.length) return '';
  return rows
    .map((row) => row.map(spreadsheetCell).join('\t'))
    .join('\n');
}

/**
 * 导出严格防 XSS 转义的标准 HTML <table>（配合 clipboard.write({ text, html }) 直粘 Excel / Word / Notion）。
 */
function toHtmlTable(table) {
  const rows = tableRowsOf(table);
  if (!rows.length) return '';
  if (rows.length === 1) {
    const tds = rows[0].map((c) => `<td>${escapeHtml(spreadsheetCell(c))}</td>`).join('');
    return `<table><tbody><tr>${tds}</tr></tbody></table>`;
  }
  const head = rows[0].map((c) => `<th>${escapeHtml(spreadsheetCell(c))}</th>`).join('');
  const body = rows.slice(1)
    .map((row) => `<tr>${row.map((c) => `<td>${escapeHtml(spreadsheetCell(c))}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

/**
 * 导出 GFM Markdown 表格（带表头分隔线与管道符转义）。
 */
function toMarkdownTable(table) {
  const rows = tableRowsOf(table);
  if (!rows.length) return '';
  const colCount = rows[0].length;
  const header = `| ${rows[0].map(escapeMarkdownCell).join(' | ')} |`;
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
  const body = rows.slice(1).map((row) => `| ${row.map(escapeMarkdownCell).join(' | ')} |`);
  return [header, sep, ...body].join('\n');
}

/* ---------- 代码缩进结构还原引擎 ---------- */

/**
 * 根据 OCR 每行起始 X 坐标与最左基线 minX 的偏移和平均字符宽度，自动推算并补齐 2/4 空格缩进。
 */
function reconstructCodeIndentation(rawBoxes, options = {}) {
  // 代码按行级或词块级还原，不强拆单行已有文本的 words，保留用户/引擎给的词块
  const boxes = normalizeBoxes(rawBoxes, { expandWords: false });
  if (!boxes.length) {
    return { text: '', lines: [], indentSize: options.indentSize || 2, charWidth: 0, minX: 0 };
  }

  const { rows, medianH } = clusterRows(boxes);
  const charWidth = estimateCharWidth(boxes, medianH);

  const lineEntries = rows.map((row) => {
    const startX = row.boxes[0].x;
    let text = row.boxes[0].text;
    for (let i = 1; i < row.boxes.length; i += 1) {
      const prev = row.boxes[i - 1];
      const cur = row.boxes[i];
      const gap = Math.max(0, cur.x - prev.x1);
      const spaces = Math.max(1, Math.round(gap / Math.max(1e-6, charWidth)));
      text += ' '.repeat(Math.min(12, spaces)) + cur.text;
    }
    return { x: startX, text };
  });

  const minX = Math.min(...lineEntries.map((l) => l.x));
  const rawOffsets = lineEntries.map((l) => Math.max(0, (l.x - minX) / Math.max(1e-6, charWidth)));
  const positiveIndents = rawOffsets.filter((v) => v >= 1.2);

  let indentSize = Number(options.indentSize);
  if (indentSize !== 2 && indentSize !== 4) {
    if (!positiveIndents.length) {
      indentSize = 2;
    } else {
      const minStep = Math.min(...positiveIndents);
      // 若最小非零缩进接近 4 列（>= 3.0 字符宽），自动判定为 4 空格缩进，否则 2 空格
      indentSize = minStep >= 3.0 ? 4 : 2;
    }
  }

  const lines = lineEntries.map((entry, idx) => {
    const rawSpaces = rawOffsets[idx];
    if (rawSpaces < indentSize * 0.45) {
      return entry.text;
    }
    const level = Math.max(1, Math.round(rawSpaces / indentSize));
    return `${' '.repeat(Math.min(80, level * indentSize))}${entry.text}`;
  });

  return {
    text: lines.join('\n'),
    lines,
    indentSize,
    charWidth,
    minX
  };
}

/**
 * 一站式结构化视觉提取入口：同时返回表格重建结果（TSV/HTML/Markdown）与缩进代码还原结果。
 */
function extractVisualStructure(boxes, options = {}) {
  const table = extractStructuredTable(boxes, options);
  const code = reconstructCodeIndentation(boxes, options);
  return {
    isTable: table.isTable,
    confidence: table.confidence,
    rowCount: table.rowCount,
    colCount: table.colCount,
    table,
    tsv: table.rows.length ? toTsv(table) : '',
    html: table.rows.length ? toHtmlTable(table) : '',
    markdown: table.rows.length ? toMarkdownTable(table) : '',
    code: code.text,
    codeMeta: { indentSize: code.indentSize, lineCount: code.lines.length }
  };
}

module.exports = {
  normalizeBoxes,
  clusterRows,
  extractStructuredTable,
  toTsv,
  toHtmlTable,
  toMarkdownTable,
  reconstructCodeIndentation,
  extractVisualStructure
};
