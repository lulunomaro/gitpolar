import 'monaco-editor/nls/lang/zh-cn.js';
import { editor, Uri, KeyMod, KeyCode } from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/editor/contrib/find/browser/findController.js';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js';
import 'monaco-editor/languages/definitions/cpp/register.js';
import 'monaco-editor/languages/definitions/xml/register.js';
import 'monaco-editor/languages/definitions/ini/register.js';
import 'monaco-editor/languages/definitions/markdown/register.js';

self.MonacoEnvironment = {getWorker: () => new Worker('/firmware/editor-worker.js', {type:'module'})};
export function sourceEditor(node, onChange, onSave) {
  const theme = () => document.documentElement.dataset.theme === 'dark' ? 'vs-dark' : 'vs';
  const view = editor.create(node, {model:null, automaticLayout:true, theme:theme(), minimap:{enabled:false},
    fontSize:14, tabSize:4, scrollBeyondLastLine:false, fixedOverflowWidgets:true, ariaLabel:'固件源码编辑器', padding:{top:10}});
  view.onDidChangeModelContent(onChange);
  view.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS,onSave);
  addEventListener('gitpolar:appearance', () => editor.setTheme(theme()));
  return {
    load(path,text,readOnly) {
      const old = view.getModel();
      view.setModel(null);
      old?.dispose();
      if (!path) return;
      const kind = path.endsWith('.ioc') ? 'ini' : /\.uv(projx|optx)$/i.test(path) ? 'xml' : undefined;
      view.setModel(editor.createModel(text,kind,Uri.file('/'+path)));
      view.updateOptions({readOnly});
    },
    value: () => view.getModel()?.getValue(undefined,true) || '',
    replace: text => { view.getModel()?.pushEditOperations([], [{range:view.getModel().getFullModelRange(),text}], () => null); }
  };
}
