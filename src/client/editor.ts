import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { EditorView, placeholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';

export type MarkdownEditorOptions = {
  value?: string;
  ariaLabelledBy?: string;
  ariaDescribedBy?: string;
  placeholder?: string;
  required?: boolean;
  onChange?: () => void;
};

export type MarkdownEditor = {
  getValue(): string;
  setValue(value: string): void;
  focus(): void;
  setInvalid(invalid: boolean): void;
  destroy(): void;
};

const editorTheme = EditorView.theme({
  '&': {
    backgroundColor: 'var(--field-bg)',
    color: 'var(--page-ink)',
    border: '1px solid var(--field-border)',
    borderRadius: '0.5rem',
    fontSize: '0.9rem',
  },
  '&.cm-focused': {
    outline: '2px solid var(--brand)',
    outlineOffset: '2px',
  },
  '&.markdown-editor-invalid': {
    borderColor: 'var(--error)',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.6',
    minHeight: '16rem',
    maxHeight: '60vh',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '0.75rem 0',
    caretColor: 'var(--brand)',
  },
  '.cm-line': {
    padding: '0 0.75rem',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--field-bg)',
    color: 'var(--subtle)',
    border: 'none',
    borderRight: '1px solid var(--field-border)',
  },
  '.cm-activeLine': {
    backgroundColor: 'var(--editor-active-line)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'var(--editor-active-line)',
    color: 'var(--page-ink)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--brand)',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--editor-selection)',
  },
  '.cm-placeholder': {
    color: 'var(--subtle)',
  },
  '.cm-tooltip': {
    backgroundColor: 'var(--card-bg)',
    border: '1px solid var(--card-border)',
  },
});

const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, color: 'var(--syntax-heading)', fontWeight: '700' },
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--syntax-link)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--syntax-link)' },
  { tag: tags.monospace, color: 'var(--syntax-code)' },
  { tag: tags.quote, color: 'var(--syntax-quote)', fontStyle: 'italic' },
  { tag: tags.meta, color: 'var(--syntax-meta)' },
  { tag: tags.comment, color: 'var(--syntax-quote)', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.operator], color: 'var(--syntax-heading)' },
  { tag: tags.string, color: 'var(--syntax-code)' },
]);

export function createMarkdownEditor(
  parent: HTMLElement,
  options: MarkdownEditorOptions = {},
): MarkdownEditor {
  const contentAttributes: Record<string, string> = {
    'aria-multiline': 'true',
    spellcheck: 'true',
  };
  if (options.ariaLabelledBy) {
    contentAttributes['aria-labelledby'] = options.ariaLabelledBy;
  }
  if (options.ariaDescribedBy) {
    contentAttributes['aria-describedby'] = options.ariaDescribedBy;
  }
  if (options.required) {
    contentAttributes['aria-required'] = 'true';
  }

  const extensions = [
    basicSetup,
    markdown(),
    EditorView.lineWrapping,
    editorTheme,
    syntaxHighlighting(markdownHighlightStyle),
    EditorView.contentAttributes.of(contentAttributes),
    EditorState.tabSize.of(2),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) {
        options.onChange?.();
      }
    }),
  ];
  if (options.placeholder) {
    extensions.push(placeholder(options.placeholder));
  }

  function createState(doc: string) {
    return EditorState.create({
      doc,
      extensions,
    });
  }

  const view = new EditorView({
    parent,
    state: createState(options.value ?? ''),
  });

  function clearInvalid() {
    view.dom.classList.remove('markdown-editor-invalid');
    view.contentDOM.removeAttribute('aria-invalid');
  }

  return {
    getValue: () => view.state.doc.toString(),
    setValue(value) {
      // Replacing state resets undo history so stale content from another page/version cannot be restored.
      view.setState(createState(value));
      clearInvalid();
    },
    focus() {
      view.focus();
    },
    setInvalid(invalid) {
      view.dom.classList.toggle('markdown-editor-invalid', invalid);
      if (invalid) {
        view.contentDOM.setAttribute('aria-invalid', 'true');
      } else {
        view.contentDOM.removeAttribute('aria-invalid');
      }
    },
    destroy() {
      view.destroy();
    },
  };
}
