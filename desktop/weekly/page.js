(action, args) => {
  const visible = element => Boolean(element.getClientRects().length) && getComputedStyle(element).visibility !== 'hidden';
  const text = element => (element.innerText || element.textContent || '').trim();
  const elements = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const exact = (label, root = document) => elements('button,a,span,div,li,[role="button"]', root)
    .filter(element => text(element) === label && ![...element.children].some(child => visible(child) && text(child) === label));
  const uniqueClick = candidates => {
    if (candidates.length !== 1) return false;
    const button = candidates[0].closest('button,a,[role="button"]') || candidates[0];
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    button.click();
    return true;
  };
  const drawers = elements('.byted-drawer-dialog-show').filter(element =>
    elements('.byted-drawer-content-header', element).some(header => text(header) === '导出记录'));
  const drawer = drawers.length === 1 ? drawers[0] : null;
  const rows = drawer ? elements('tbody tr', drawer).map(element => ({ element, text: text(element) })) : [];
  const filename = row => row.match(/商家列表[_\s-]+\d{4}[_\s:-]+\d{1,2}[_\s:-]+\d{1,2}[_\s:-]+\d{1,2}[_\s:-]+\d{1,2}[_\s:-]+\d{1,2}(?:\.xlsx)?/i)?.[0];
  const selectedDates = () => {
    const preview = elements('.dd-advanced-date-picker-preview-content');
    if (preview.length !== 1) return null;
    const dates = text(preview[0]).split(/\s*[～~至]\s*/);
    return dates.length === 2 && dates.every(date => /^\d{4}-\d{2}-\d{2}$/.test(date)) ? dates : null;
  };
  switch (action) {
    case 'click': return uniqueClick(exact(args));
    case 'has': return exact(args).length > 0;
    case 'calendar': return elements('.byted-date-panel-range').length === 1;
    case 'selectedDates': return selectedDates();
    case 'calendarPoint': {
      const triggers = exact('自定义时间');
      if (triggers.length !== 1) return null;
      const trigger = triggers[0];
      trigger.scrollIntoView({block: 'center'});
      const rect = trigger.getBoundingClientRect();
      return {x: Math.round(rect.x + rect.width/2), y: Math.round(rect.y + rect.height/2)};
    }
    case 'focusCalendar': return exact('自定义时间')[0]?.dispatchEvent(new FocusEvent('focusin', {bubbles:true}));
    case 'calendarTitles': return elements('.byted-date-nav-center').map(text);
    case 'day': {
      const [year, month, day] = args.split('-').map(Number);
      const panels = elements('.byted-date-panel-range .byted-date-view');
      const months = panels.map(panel => {
        const title = text(panel.querySelector('.byted-date-nav-center')).replace(/\s/g, '');
        const match = title.match(/(\d{4})年?[-/.]?(\d{1,2})月?/);
        return match ? Number(match[1]) * 12 + Number(match[2]) : null;
      });
      if (!panels.length || months.includes(null)) return false;
      const wanted = year * 12 + month;
      const panel = panels[months.indexOf(wanted)];
      if (panel) return uniqueClick(elements('.byted-date-item.byted-date-grid-in:not(.byted-date-disabled)', panel)
        .filter(element => text(element) === String(day)));
      if (wanted < Math.min(...months)) uniqueClick(elements('.byted-date-nav-prev .byted-icon-left', panels[0]));
      if (wanted > Math.max(...months)) uniqueClick(elements('.byted-date-nav-next .byted-icon-right', panels.at(-1)));
      return false;
    }
    case 'summary': {
      const counts = [...document.body.innerText.matchAll(/商家数量\s*[：:]\s*([\d,]+)/g)];
      const applied = selectedDates()?.join('|') === args.join('|');
      if (!applied || counts.length !== 1 || !exact('全部商家').length ||
          elements('.byted-loading-spin,[aria-busy=true]').length) return null;
      return Number(counts[0][1].replaceAll(',', ''));
    }
    case 'closeRecords': return drawer && uniqueClick(elements('.byted-drawer-close-icon', drawer));
    case 'recordsOpen': return Boolean(drawer);
    case 'recordState': return {drawers: drawers.length, rows: rows.length,
      loaded: Boolean(drawer?.querySelector('thead')), size: [innerWidth,innerHeight],
      tableWidth: drawer?.querySelector('.lifep-table-inner')?.getBoundingClientRect().width,
      tableHeight: drawer?.querySelector('.lifep-table-inner')?.getBoundingClientRect().height,
      labels: drawer?.innerText.split('\n').slice(0,6).filter(t=>t.length<15),
      preview: elements('.dd-advanced-date-picker-preview-content').map(text)};
    case 'files': {
      if (!drawer || !(rows.length || /暂无(?:数据|记录)/.test(text(drawer)))) return null;
      return rows.map(row => filename(row.text)).filter(Boolean);
    }
    case 'redraw': window.dispatchEvent(new Event('resize')); return true;
    case 'download': {
      const matching = rows.filter(row => filename(row.text) === args);
      return matching.length === 1 && uniqueClick(exact('下载', matching[0].element));
    }
    case 'downloadLink': {
      const matching = rows.filter(row => filename(row.text) === args);
      const links = matching.length === 1 ? exact('下载', matching[0].element) : [];
      return links.length === 1 ? links[0].closest('a[href]')?.href || '' : '';
    }
    default: throw new Error('未知页面操作');
  }
}
