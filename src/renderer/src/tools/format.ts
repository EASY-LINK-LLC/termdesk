import { format } from 'prettier/standalone'
import babel from 'prettier/plugins/babel'
import estree from 'prettier/plugins/estree'
import html from 'prettier/plugins/html'
import postcss from 'prettier/plugins/postcss'
import yaml from 'prettier/plugins/yaml'
import xml from 'xml-formatter'
import { format as sql } from 'sql-formatter'
import MarkdownIt from 'markdown-it'
import type { ToolFields } from '../../../shared/toolbox'

export const formatIds = ['js', 'html', 'css', 'yaml', 'json', 'xml', 'sql', 'markdown']
export async function formatDocument(id: string, f: ToolFields) {
  const text = f.input
  if (!text.trim()) throw Error('请输入源文')
  const tabWidth = f.indent === '4' ? 4 : 2
  if (id === 'markdown') {
    // Render only locally generated markup. No raw HTML, external resources or navigation.
    const md = new MarkdownIt({ html: false, linkify: false })
    md.renderer.rules.image = (tokens, index) => md.utils.escapeHtml(tokens[index].content)
    md.renderer.rules.link_open = () => '<span class="link">'
    md.renderer.rules.link_close = () => '</span>'
    return md.render(text)
  }
  if (id === 'xml')
    return xml(text, {
      strictMode: true,
      indentation: ' '.repeat(tabWidth),
      collapseContent: true,
      lineSeparator: '\n',
    })
  if (id === 'sql') return sql(text, { language: f.dialect as 'sql' | 'mysql' | 'postgresql', tabWidth })
  if (id === 'json') {
    JSON.parse(text)
    // Preserve number tokens (including integers beyond Number.MAX_SAFE_INTEGER).
    if (f.mode === '压缩') return text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (t) => (t[0] === '"' ? t : ''))
  }
  const parser = id === 'js' ? 'babel' : id === 'json' ? 'json-stringify' : id
  return (await format(text, { parser, tabWidth, plugins: [babel, estree, html, postcss, yaml] })).trimEnd()
}
