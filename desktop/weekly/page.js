(action, args) => {
  const visible = element => Boolean(element.getClientRects().length) && getComputedStyle(element).visibility !== 'hidden';
  const text = element => (element.innerText || element.textContent || '').trim();
  const elements = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const exact = (label, root = document) => elements('button,a,span,div,li,h2,h3,h4,[role="button"],[role="heading"]', root)
    .filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight &&
        text(element) === label && ![...element.children].some(child => visible(child) && text(child) === label);
    });
  const uniqueClick = candidates => {
    if (candidates.length !== 1) return false;
    const button = candidates[0].closest('button,a,[role="button"]') || candidates[0];
    if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    button.click();
    return true;
  };
  const count = (label, pattern) => {
    const match = label.match(pattern);
    if (!match) return null;
    const selected = Number(match[1]);
    const total = Number(match[2]);
    if (!Number.isSafeInteger(total) || total < 1 || selected > total) return null;
    return { selected, total };
  };
  const columnCounts = element => count(text(element), /^自定义列表\s*(\d+)\s*\/\s*(\d+)$/);
  const columnButtons = () => elements('button,a,span,div,[role="button"]')
    .map(element => ({ element, counts: columnCounts(element) }))
    .filter(({ element, counts }) => counts && ![...element.children].some(child => visible(child) && columnCounts(child)));
  const columnDialog = () => {
    const titles = exact('自定义列表');
    if (!titles.length) return null;
    if (titles.length !== 1) return false;
    for (let root = titles[0].parentElement; root && root !== document.body; root = root.parentElement) {
      const counts = count(text(root), /已选\s*(\d+)\s*\/\s*(\d+)\s*个指标/);
      const confirm = exact('确定', root);
      if (counts && confirm.length === 1) return { root, counts, confirm };
    }
    return false;
  };
  const columnsComplete = (buttons, dialog) => dialog === null && buttons.length === 1 &&
    buttons[0].counts.selected === buttons[0].counts.total;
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
  const cooperationDrawer = () => {
    return elements('.okee-lp-drawer-dialog-show,.byted-drawer-dialog-show')
      .filter(root => text(root.querySelector('.okee-lp-drawer-content-header,.byted-drawer-content-header') || root) === '批量导出记录');
  };
  const cooperationRows = root => elements('tbody tr,[role="row"]', root).map(row => ({
    row, fields: [...row.querySelectorAll('td,[role="cell"]')].map(text),
  })).filter(item => /^服务中合作明细\d{8}\.xlsx$/u.test(item.fields[0] || ''));
  const servingTab = () => elements('.okee-lp-tab-bar-item,[role="tab"]')
    .filter(node => /^服务中\s*[\d,]+$/u.test(text(node)));
  switch (action) {
    case 'click': return uniqueClick(exact(args));
    case 'has': return exact(args).length > 0;
    case 'cooperationCount': {
      const values = (document.body?.innerText || '').match(/合作数\s*[：:]\s*([\d,]+)/);
      const tab = servingTab();
      if (!values || tab.length !== 1 || elements('.byted-loading-spin,.okee-lp-loading-spin,[aria-busy=true]').length) return null;
      const selected = tab[0].closest('[aria-selected="true"],.okee-lp-tab-bar-item-active,[class*="tab-active"],[class*="tab-selected"]');
      if (!selected) return null;
      const total = Number(values[1].replaceAll(',', ''));
      return Number(text(tab[0]).replace(/[^\d]/g, '')) === total ? total : null;
    }
    case 'cooperationTab': return uniqueClick(servingTab());
    case 'cooperationRecordsOpen': return cooperationDrawer().length === 1;
    case 'cooperationState': return elements('[class*="drawer"],[role="dialog"]')
      .filter(root => text(root).includes('批量导出记录')).map(root => ({
        className: String(root.className), exact: exact('批量导出记录', root).length,
        hasTable: Boolean(root.querySelector('table,[role="row"],[class*="table"],[class*="empty"]')),
        left: root.getBoundingClientRect().left, right: root.getBoundingClientRect().right, width: innerWidth,
      })).slice(-8);
    case 'closeCooperationRecords': {
      const records = cooperationDrawer();
      if (records.length !== 1) return false;
      const dialog = records[0].closest('.okee-lp-drawer-dialog,.byted-drawer-dialog-show') || records[0];
      const controls = elements('.okee-lp-drawer-close-icon,.byted-drawer-close-icon,'
        + '[aria-label="Close"],[aria-label="关闭"]', dialog);
      return uniqueClick(controls);
    }
    case 'cooperationFiles': {
      const records = cooperationDrawer();
      if (records.length !== 1 || !(records[0].querySelector('tbody tr,[role="row"]') || /暂无|无数据|内容为空/.test(text(records[0])))) return null;
      return cooperationRows(records[0]).map(({ fields }) => ({ name: fields[0], status: fields[1], timestamp: fields[2] }));
    }
    case 'cooperationDownload':
    case 'cooperationDownloadPoint': {
      const records = cooperationDrawer();
      if (records.length !== 1) return false;
      const found = cooperationRows(records[0]).filter(({ fields }) => fields[0] === args.name &&
        fields[1] === '生成成功' && fields[2] === args.timestamp);
      if (found.length !== 1) return false;
      const buttons = [...found[0].row.querySelectorAll('button,a,[role="button"]')]
        .filter(element => text(element) === '下载');
      if (buttons.length !== 1) return false;
      if (action === 'cooperationDownload') return uniqueClick(buttons);
      buttons[0].scrollIntoView({ block: 'nearest' });
      const rect = buttons[0].getBoundingClientRect();
      return rect.width && rect.height && { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    }
    case 'confirmCooperationExport': {
      const dialog = elements('[role="dialog"],[class*="modal"],[class*="dialog"]')
        .filter(root => text(root).includes('批量导出') && text(root).includes('导出列表所有数据') && exact('确定', root).length === 1);
      const innermost = dialog.filter(root => !dialog.some(other => other !== root && root.contains(other)));
      return innermost.length === 1 && uniqueClick(exact('确定', innermost[0]));
    }
    case 'ensureExportColumns': {
      const buttons = columnButtons();
      const dialog = columnDialog();
      if (columnsComplete(buttons, dialog)) return true;
      if (dialog === null && buttons.length === 1) uniqueClick([buttons[0].element]);
      if (!dialog) return false;
      if (dialog.counts.selected === dialog.counts.total) {
        uniqueClick(dialog.confirm);
      } else {
        const checkbox = [...dialog.root.querySelectorAll('input[type="checkbox"],[role="checkbox"]')].reverse()
          .find(input => visible(input.closest('label') || input) && !input.matches(':disabled') &&
            !input.closest('[aria-disabled="true"]') &&
            (input.matches('input') ? !input.checked && !input.indeterminate : input.getAttribute('aria-checked') === 'false'));
        checkbox?.click();
      }
      return false;
    }
    case 'exportDetails': return columnsComplete(columnButtons(), columnDialog()) && uniqueClick(exact('导出明细'));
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
