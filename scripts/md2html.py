#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
md2html.py —— 把交付手册的 Markdown 转成适合转 Word 的 HTML。

只覆盖手册实际用到的语法：标题（h1-h4）、表格、代码块、有序/无序列表、
引用块、段落，以及行内的 **加粗**、`等宽`、链接。
样式刻意克制：黑白为主，一个蓝色做标题与表头，不堆装饰。
"""

import html
import re
import sys
from pathlib import Path

CSS = """
body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; font-size: 10.5pt;
       line-height: 1.75; color: #1f2329; }
h1 { font-size: 20pt; color: #185fa5; border-bottom: 2px solid #185fa5;
     padding-bottom: 6pt; margin-top: 0; }
h2 { font-size: 14pt; color: #185fa5; margin-top: 20pt; }
h3 { font-size: 12pt; color: #0f6e56; margin-top: 14pt; }
h4 { font-size: 11pt; color: #444441; margin-top: 12pt; }
p { margin: 6pt 0; }
table { border-collapse: collapse; width: 100%; margin: 10pt 0; font-size: 9.5pt; }
th { background: #e6f1fb; color: #0c447c; border: 0.5pt solid #b0b8c4;
     padding: 6pt 8pt; text-align: left; font-weight: bold; }
td { border: 0.5pt solid #b0b8c4; padding: 6pt 8pt; vertical-align: top; }
tr:nth-child(even) td { background: #f7f9fc; }
pre { background: #f5f6f7; border-left: 3pt solid #185fa5; padding: 8pt 10pt;
      font-family: Consolas, Menlo, monospace; font-size: 9pt; line-height: 1.5;
      white-space: pre-wrap; margin: 8pt 0; }
code { font-family: Consolas, Menlo, monospace; font-size: 9.5pt;
       background: #f0f1f2; padding: 1pt 3pt; }
blockquote { border-left: 3pt solid #b0b8c4; background: #f7f9fc;
             margin: 8pt 0; padding: 8pt 12pt; color: #444441; }
ul, ol { margin: 6pt 0 6pt 22pt; }
li { margin: 3pt 0; }
strong { color: #0c447c; }
"""


def inline(text: str) -> str:
    """行内语法：先转义，再把 **加粗** / `等宽` / [链接](url) 还原成标签。"""
    text = html.escape(text)
    text = re.sub(r'\*\*(.+?)\*\*', r'<strong>\1</strong>', text)
    text = re.sub(r'`([^`]+)`', r'<code>\1</code>', text)
    text = re.sub(r'\[([^\]]+)\]\((https?://[^)]+)\)', r'<a href="\2">\1</a>', text)
    return text


def convert(md_text: str) -> str:
    lines = md_text.split('\n')
    out = []
    i = 0
    n = len(lines)

    while i < n:
        line = lines[i]
        stripped = line.strip()

        # 代码块
        if stripped.startswith('```'):
            i += 1
            buf = []
            while i < n and not lines[i].strip().startswith('```'):
                buf.append(html.escape(lines[i]))
                i += 1
            i += 1
            out.append('<pre>' + '\n'.join(buf) + '</pre>')
            continue

        # 表格：当前行是 |...| 且下一行是分隔行
        if stripped.startswith('|') and i + 1 < n and re.match(r'^\|[\s:|-]+\|$', lines[i + 1].strip()):
            def cells(row):
                return [c.strip() for c in row.strip().strip('|').split('|')]
            header = cells(stripped)
            i += 2
            rows = []
            while i < n and lines[i].strip().startswith('|'):
                rows.append(cells(lines[i].strip()))
                i += 1
            out.append('<table><thead><tr>' +
                       ''.join(f'<th>{inline(c)}</th>' for c in header) +
                       '</tr></thead><tbody>' +
                       ''.join('<tr>' + ''.join(f'<td>{inline(c)}</td>' for c in r) + '</tr>'
                               for r in rows) +
                       '</tbody></table>')
            continue

        # 标题
        m = re.match(r'^(#{1,4})\s+(.*)$', stripped)
        if m:
            level = len(m.group(1))
            out.append(f'<h{level}>{inline(m.group(2))}</h{level}>')
            i += 1
            continue

        # 引用块（连续的 > 行合成一段）
        if stripped.startswith('>'):
            buf = []
            while i < n and lines[i].strip().startswith('>'):
                buf.append(lines[i].strip().lstrip('>').strip())
                i += 1
            out.append('<blockquote>' + '<br/>'.join(inline(b) for b in buf if b) + '</blockquote>')
            continue

        # 列表（有序 / 无序）
        if re.match(r'^\s*([-*]|\d+\.)\s+', line):
            ordered = bool(re.match(r'^\s*\d+\.', line))
            items = []
            while i < n and re.match(r'^\s*([-*]|\d+\.)\s+', lines[i]):
                items.append(re.sub(r'^\s*([-*]|\d+\.)\s+', '', lines[i]).strip())
                i += 1
            tag = 'ol' if ordered else 'ul'
            out.append(f'<{tag}>' + ''.join(f'<li>{inline(it)}</li>' for it in items) + f'</{tag}>')
            continue

        # 空行
        if not stripped:
            i += 1
            continue

        # 段落：连续非空行合成一段
        buf = []
        while i < n and lines[i].strip() and not re.match(r'^(#{1,4}\s|\||>|```|\s*([-*]|\d+\.)\s)', lines[i].strip()):
            buf.append(lines[i].strip())
            i += 1
        if buf:
            out.append('<p>' + '<br/>'.join(inline(b) for b in buf) + '</p>')
        else:
            i += 1

    return ('<!DOCTYPE html><html><head><meta charset="utf-8"/>'
            '<style>' + CSS + '</style></head><body>' + '\n'.join(out) + '</body></html>')


def main():
    if len(sys.argv) < 3:
        print('用法: python3 md2html.py <输入.md> <输出.html>')
        sys.exit(1)
    src = Path(sys.argv[1]).expanduser().resolve()
    dst = Path(sys.argv[2]).expanduser().resolve()
    dst.parent.mkdir(parents=True, exist_ok=True)
    out = convert(src.read_text(encoding='utf-8'))
    dst.write_text(out, encoding='utf-8')
    print(f'✅ 已生成 {dst}（{len(out)} 字符）')


if __name__ == '__main__':
    main()
