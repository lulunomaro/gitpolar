import React from 'react';
import { createRoot } from 'react-dom/client';
import { DocxEditor } from '@docx-editor.dev/react';
import zhCN from '@docx-editor.dev/i18n/zh-CN';
import '@docx-editor.dev/react/styles.css';
export { joinRoom } from './collaboration.mjs';
export function mount(host, options) {
  const ref = React.createRef();
  const root = createRoot(host);
  let editable = options.edit;
  let name = options.name;
  const render = (title) =>
    root.render(
      React.createElement(DocxEditor, {
        ref,
        document: options.document,
        mode: editable ? 'edit' : 'view',
        title,
        modules: options.modules,
        renderTitleBarRight: () => React.createElement('span', { className: 'gp-host-title', hidden: true }),
        locale: 'zh-CN',
        i18n: zhCN,
        author: options.author,
        onReady: options.ready,
        onChange: options.change,
        onSave: options.commit,
        menu: false,
        className: 'gp-full-editor',
      }),
    );
  render(options.name);
  return {
    bytes: () => ref.current.save(),
    rename(title) {
      name = title;
      render(name);
    },
    readOnly() {
      if (editable) {
        editable = false;
        render(name);
      }
    },
  };
}
