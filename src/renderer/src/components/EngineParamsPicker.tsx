import React, { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Plus, Minus, Search, RotateCcw, X } from 'lucide-react'
import type { CommandParam, CommandsSchema, EngineKind } from '../../../shared/types'
import { ENGINE_LABELS } from '../utils/engine'
import '../styles/params-editor.css'

export type PickerFilter = 'all' | 'added' | 'not-added'

interface Props {
  engine: Exclude<EngineKind, 'other'>
  schema: CommandsSchema
  /** null = 全部显示 */
  visibleArgs: string[] | null
  initialFilter?: PickerFilter
  onToggle: (arg: string) => void
  onReset: () => void
  onClose: () => void
}

const TYPE_LABELS: Record<CommandParam['type'], string> = {
  boolean: '开关',
  number: '数值',
  string: '文本',
  select: '选项',
  text: '多行文本',
}

/** 「添加 / 取消参数」面板：按引擎原有分类列出 --help 的全部参数，逐项 +/- 选择显示 */
export default function EngineParamsPicker({ engine, schema, visibleArgs, initialFilter = 'all', onToggle, onReset, onClose }: Props) {
  const [filter, setFilter] = useState<PickerFilter>(initialFilter)
  const [query, setQuery] = useState('')
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const allItems = useMemo(() => {
    const out: { cmd: CommandParam; category: string }[] = []
    for (const cat of schema.categories) {
      for (const cmd of cat.commands || []) out.push({ cmd, category: cat.name })
    }
    return out
  }, [schema])

  const visibleSet = useMemo(() => {
    if (visibleArgs === null) return new Set(allItems.map(i => i.cmd.arg))
    return new Set(visibleArgs)
  }, [visibleArgs, allItems])

  // 保持与主参数设置一致的分类顺序，每个分类内部独立成组
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    return schema.categories.map(cat => {
      const items = (cat.commands || []).filter(cmd => {
        if (filter === 'added' && !visibleSet.has(cmd.arg)) return false
        if (filter === 'not-added' && visibleSet.has(cmd.arg)) return false
        if (!q) return true
        return (
          cmd.arg.toLowerCase().includes(q) ||
          (cmd.short && cmd.short.toLowerCase().includes(q)) ||
          cmd.label.toLowerCase().includes(q) ||
          cmd.description.toLowerCase().includes(q)
        )
      })
      const total = (cat.commands || []).length
      const added = (cat.commands || []).filter(c => visibleSet.has(c.arg)).length
      return { name: cat.name, icon: cat.icon, items, total, added }
    }).filter(g => (selectedCategory === null || g.name === selectedCategory) && g.items.length > 0)
  }, [schema, filter, query, visibleSet, selectedCategory])

  // 输入框下方一排分类主标签：点击直接切换/聚焦对应分类
  const categoryTags = useMemo(() => {
    const q = query.trim().toLowerCase()
    return schema.categories.map(cat => {
      const matched = (cat.commands || []).filter(cmd => {
        if (filter === 'added' && !visibleSet.has(cmd.arg)) return false
        if (filter === 'not-added' && visibleSet.has(cmd.arg)) return false
        if (!q) return true
        return (
          cmd.arg.toLowerCase().includes(q) ||
          (cmd.short && cmd.short.toLowerCase().includes(q)) ||
          cmd.label.toLowerCase().includes(q) ||
          cmd.description.toLowerCase().includes(q)
        )
      }).length
      return { name: cat.name, matched }
    })
  }, [schema, filter, query, visibleSet])

  const addedCount = allItems.filter(i => visibleSet.has(i.cmd.arg)).length
  const shownCount = groups.reduce((sum, g) => sum + g.items.length, 0)

  return createPortal(
    <div className="modal-overlay modal-overlay--plain param-picker-overlay" onClick={e => { e.stopPropagation(); onClose() }}>
      <div className="modal param-picker-modal" onClick={e => e.stopPropagation()}>
        <div className="param-picker-header">
          <div>
            <h2 className="modal-title">{ENGINE_LABELS[engine]} · 管理启动参数</h2>
            <div className="param-modal-subtitle">
              已添加 {addedCount} / 共 {allItems.length} 个参数 · 按分类选择要显示的启动项
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onReset} title="恢复该引擎的默认显示参数">
              <RotateCcw size={13} /> 恢复默认
            </button>
            <button type="button" className="btn btn-ghost btn-icon" onClick={onClose} aria-label="关闭">
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="param-picker-toolbar">
          <div className="param-picker-filters">
            {([
              ['all', `全部 (${allItems.length})`],
              ['added', `已添加 (${addedCount})`],
              ['not-added', `未添加 (${allItems.length - addedCount})`],
            ] as [PickerFilter, string][]).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`param-picker-filter ${filter === key ? 'active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="param-picker-search">
            <Search size={14} />
            <input
              type="text"
              className="form-input"
              placeholder="搜索参数名、说明..."
              value={query}
              onChange={e => setQuery(e.target.value)}
            />
          </div>
        </div>

        <div className="param-picker-category-bar">
          <button
            type="button"
            className={`param-picker-category-tag ${selectedCategory === null ? 'active' : ''}`}
            onClick={() => setSelectedCategory(null)}
          >
            全部分类
          </button>
          {categoryTags.map(cat => (
            <button
              key={cat.name}
              type="button"
              className={`param-picker-category-tag ${selectedCategory === cat.name ? 'active' : ''} ${cat.matched === 0 ? 'empty' : ''}`}
              onClick={() => setSelectedCategory(selectedCategory === cat.name ? null : cat.name)}
            >
              {cat.name}
              <span className="param-picker-category-count">{cat.matched}</span>
            </button>
          ))}
        </div>

        <div className="param-picker-body">
          {shownCount === 0 ? (
            <div className="text-center py-6 text-sm text-muted">没有匹配的参数。</div>
          ) : (
            groups.map(group => (
              <div key={group.name} className="param-picker-group">
                <div className="param-picker-group-header">
                  <span>{group.name}</span>
                  <span className="param-picker-group-count">已添加 {group.added} / {group.total}</span>
                </div>
                <div className="param-chip-grid">
                  {group.items.map(cmd => {
                    const added = visibleSet.has(cmd.arg)
                    return (
                      <button
                        key={cmd.arg}
                        type="button"
                        className={`param-chip ${added ? 'added' : ''}`}
                        onClick={() => onToggle(cmd.arg)}
                      >
                        <div className="param-chip-top">
                          <span className="param-chip-arg">
                            {cmd.short ? `${cmd.short}, ` : ''}{cmd.arg}
                          </span>
                          <span className="param-chip-toggle" aria-hidden="true">
                            {added ? <Minus size={13} /> : <Plus size={13} />}
                          </span>
                        </div>
                        <div className="param-chip-label">{cmd.label}</div>
                        <div className="param-chip-desc">{cmd.description}</div>
                        <div className="param-chip-meta">
                          <span>{TYPE_LABELS[cmd.type]}</span>
                          {cmd.default !== undefined && <span>默认 {String(cmd.default)}</span>}
                        </div>
                      </button>
                    )
                  })}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body
  )
}
