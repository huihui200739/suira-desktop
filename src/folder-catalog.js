'use strict';

// Stable keys are shared by the renderer and the main process. Only these
// three choices may travel over IPC. Labels and artwork live in the UI.
(function (root) {
  const tones = {
    lilac: '紫藤', lake: '晴湖', honey: '金杏', mint: '薄荷', rose: '桃花',
    dusk: '晚霞', sea: '海盐', sage: '青苔', ink: '暮蓝', pearl: '月白'
  };
  const stickers = {
    photo:'相片', camera:'相机', leaf:'新芽', palette:'调色盘', film:'场记板', headphones:'耳机',
    rocket:'火箭', planet:'行星', moon:'星月', sun:'日出', mountain:'雪山', rainbow:'彩虹',
    cat:'小橘猫', whale:'鲸鱼', penguin:'企鹅', fox:'狐狸', paw:'猫爪', bee:'蜜蜂',
    tulip:'郁金香', cherry:'樱桃', coffee:'咖啡', cake:'蛋糕', melon:'西瓜', avocado:'牛油果',
    book:'手账', mail:'信笺', laptop:'代码', game:'手柄', plane:'纸飞机', gem:'宝石'
  };
  const finishes = { cut:'贴纸', stamp:'邮票', glass:'玻璃章' };
  function normalize(input) {
    if (!input || typeof input !== 'object') return null;
    const { tone, sticker, finish } = input;
    if (![tone,sticker,finish].every(k => typeof k === 'string') ||
        !Object.hasOwn(tones,tone) || !Object.hasOwn(finishes,finish) ||
        !(sticker === 'none' || Object.hasOwn(stickers,sticker))) return null;
    return { tone, sticker, finish };
  }
  const catalog = { tones, stickers, finishes, normalize };
  if (typeof module !== 'undefined') module.exports = catalog;
  else root.SuiraFolderCatalog = catalog;
})(globalThis);
