import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export interface SQLTable {
  name: string
  columns: { name: string; type: string; pk?: boolean; fk?: string }[]
  rowCount: number
}

export interface QueryPlan {
  operation: string
  table?: string
  cost: number
  rows: number
  children: QueryPlan[]
  index?: string
  filter?: string
}

export interface TableAlias {
  alias: string
  table: string
}

export interface ParsedQuery {
  type: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE' | 'UNKNOWN'
  tables: string[]
  aliases: TableAlias[]
  columns: string[]
  joins: { type: string; table: string; condition: string }[]
  whereConditions: string[]
  orderBy: string[]
  groupBy: string[]
  limit?: number
  complexity: number
  suggestions: string[]
  estimatedCost: number
}

const SCHEMA: SQLTable[] = [
  { name: 'users', rowCount: 50000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'username', type: 'VARCHAR(50)' },
    { name: 'email', type: 'VARCHAR(100)' }, { name: 'created_at', type: 'TIMESTAMP' },
    { name: 'status', type: 'ENUM' }
  ]},
  { name: 'orders', rowCount: 200000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'user_id', type: 'INT', fk: 'users.id' },
    { name: 'product_id', type: 'INT', fk: 'products.id' }, { name: 'amount', type: 'DECIMAL' },
    { name: 'status', type: 'VARCHAR(20)' }, { name: 'created_at', type: 'TIMESTAMP' }
  ]},
  { name: 'products', rowCount: 10000, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'name', type: 'VARCHAR(200)' },
    { name: 'price', type: 'DECIMAL' }, { name: 'category_id', type: 'INT', fk: 'categories.id' },
    { name: 'stock', type: 'INT' }
  ]},
  { name: 'categories', rowCount: 100, columns: [
    { name: 'id', type: 'INT', pk: true }, { name: 'name', type: 'VARCHAR(50)' },
    { name: 'parent_id', type: 'INT' }
  ]},
]

// 不会被视为表别名的 SQL 关键字
const RESERVED_WORDS = new Set([
  'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'FULL', 'ON',
  'GROUP', 'ORDER', 'BY', 'LIMIT', 'HAVING', 'SET', 'VALUES', 'UNION', 'SELECT',
  'FROM', 'AS', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'ASC', 'DESC', 'DISTINCT',
])

// 从 FROM / JOIN / INTO / UPDATE 子句提取表名与别名映射（含逗号分隔的多表 FROM）
function parseTableAliases(sql: string): { tables: string[]; aliasMap: Record<string, string> } {
  const tables: string[] = []
  const aliasMap: Record<string, string> = {}
  const addTable = (table?: string, alias?: string) => {
    if (!table) return
    const t = table.toLowerCase()
    if (!tables.includes(t)) tables.push(t)
    aliasMap[t] = t // 表名本身也作为可解析前缀
    if (alias && !RESERVED_WORDS.has(alias.toUpperCase())) aliasMap[alias.toLowerCase()] = t
  }
  for (const m of sql.matchAll(/(?:FROM|JOIN|INTO|UPDATE)\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?/gi)) {
    addTable(m[1], m[2])
  }
  // FROM users u, orders o 形式中逗号后的额外表
  for (const m of sql.matchAll(/FROM\s+([\s\S]*?)(?:\bWHERE\b|\bGROUP\s+BY\b|\bORDER\s+BY\b|\bHAVING\b|\bLIMIT\b|$)/gi)) {
    const segment = m[1].replace(/\([^()]*\)/g, ' ') // 剔除括号内容（子查询/函数），避免误切分
    for (const part of segment.split(',').slice(1)) {
      const pm = part.trim().match(/^([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?/)
      if (pm) addTable(pm[1], pm[2])
    }
  }
  return { tables, aliasMap }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 把表达式中的 别名.列 还原为 完整表名.列（跳过字符串字面量）
export function restoreAliases(expr: string, aliasMap: Record<string, string>): string {
  const aliases = Object.keys(aliasMap).filter(a => aliasMap[a] !== a).sort((a, b) => b.length - a.length)
  if (!aliases.length) return expr
  const pattern = new RegExp(`\\b(${aliases.map(escapeRegExp).join('|')})\\s*\\.\\s*`, 'gi')
  return expr.split(/('[^']*'|"[^"]*")/).map((seg, i) =>
    i % 2 === 1 ? seg : seg.replace(pattern, (_m, a: string) => aliasMap[a.toLowerCase()] + '.')
  ).join('')
}

function parseSQL(sql: string): ParsedQuery {
  sql = sql.replace(/;+\s*$/, '') // 去掉末尾分号，避免污染展示结果
  const up = sql.toUpperCase().trim()
  const type = (['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE'].find(t => up.startsWith(t)) as ParsedQuery['type']) || 'UNKNOWN'
  const { tables, aliasMap } = parseTableAliases(sql)
  const aliases: TableAlias[] = Object.entries(aliasMap)
    .filter(([alias, table]) => alias !== table)
    .map(([alias, table]) => ({ alias, table }))

  const columns = (type === 'SELECT'
    ? sql.match(/SELECT\s+([\s\S]*?)\s+FROM/i)?.[1]?.split(',').map(s => s.trim()) || []
    : []
  ).map(c => restoreAliases(c, aliasMap))

  const joins = Array.from(sql.matchAll(/(LEFT|RIGHT|INNER|OUTER|CROSS|FULL)?\s*JOIN\s+([a-zA-Z_]\w*)(?:\s+(?:AS\s+)?([a-zA-Z_]\w*))?\s+ON\s+([\s\S]+?)(?=\s+(?:(?:LEFT|RIGHT|INNER|OUTER|CROSS|FULL)(?:\s+OUTER)?\s+)?JOIN\b|\s+WHERE\b|\s+GROUP\s+BY|\s+ORDER\s+BY|\s+HAVING\b|\s+LIMIT\b|$)/gi))
    .map(m => ({ type: (m[1] || 'INNER').trim().toUpperCase(), table: m[2].toLowerCase(), condition: restoreAliases(m[4].trim(), aliasMap) }))

  const whereMatch = sql.match(/WHERE\s+([\s\S]*?)(?:\bGROUP\b|\bORDER\b|\bLIMIT\b|$)/i)
  const whereConditions = (whereMatch ? whereMatch[1].split(/\s+AND\s+|\s+OR\s+/i).map(s => s.trim()).filter(Boolean) : [])
    .map(c => restoreAliases(c, aliasMap))
  const orderBy = (sql.match(/ORDER\s+BY\s+([\s\S]*?)(?:\bLIMIT\b|$)/i)?.[1]?.split(',').map(s => s.trim()) || [])
    .map(c => restoreAliases(c, aliasMap))
  const groupBy = (sql.match(/GROUP\s+BY\s+([\s\S]*?)(?:\bHAVING\b|\bORDER\b|\bLIMIT\b|$)/i)?.[1]?.split(',').map(s => s.trim()) || [])
    .map(c => restoreAliases(c, aliasMap))
  const limitMatch = sql.match(/LIMIT\s+(\d+)/i)
  const limit = limitMatch ? parseInt(limitMatch[1]) : undefined

  const complexity = tables.length + joins.length * 2 + whereConditions.length + orderBy.length + (sql.includes('DISTINCT') ? 3 : 0) + (sql.includes('HAVING') ? 2 : 0)
  const estimatedCost = tables.reduce((sum, t) => { const tbl = SCHEMA.find(s => s.name === t); return sum + (tbl?.rowCount || 1000) }, 0) * (joins.length + 1) / (limit || 100)

  const suggestions: string[] = []
  if (joins.length > 3) suggestions.push('连接表过多（>3），考虑分解查询')
  if (!whereConditions.length && type === 'SELECT') suggestions.push('无 WHERE 条件，将扫描全表')
  if (/SELECT\s+\*/i.test(sql)) suggestions.push('避免 SELECT *，明确指定列名')
  if (/LIKE\s+'%/i.test(sql)) suggestions.push("前缀通配符 LIKE '%...' 无法使用索引")
  if (!limit && type === 'SELECT') suggestions.push('建议添加 LIMIT 限制结果集大小')

  return { type, tables, aliases, columns, joins, whereConditions, orderBy, groupBy, limit, complexity, suggestions, estimatedCost: Math.round(estimatedCost) }
}

function buildPlan(parsed: ParsedQuery): QueryPlan {
  if (parsed.tables.length === 0) return { operation: 'EMPTY', cost: 0, rows: 0, children: [] }
  const tableScans: QueryPlan[] = parsed.tables.map(t => {
    const tbl = SCHEMA.find(s => s.name === t)
    return { operation: parsed.whereConditions.length > 0 ? 'Index Scan' : 'Seq Scan', table: t, cost: (tbl?.rowCount || 1000) * 0.01, rows: Math.round((tbl?.rowCount || 1000) * (parsed.whereConditions.length > 0 ? 0.1 : 1)), children: [], index: parsed.whereConditions.length > 0 ? 'idx_' + t + '_id' : undefined }
  })
  if (tableScans.length === 1) {
    const root: QueryPlan = { operation: 'Sort', cost: tableScans[0].cost * 1.2, rows: tableScans[0].rows, children: [tableScans[0]] }
    return root
  }
  const join: QueryPlan = { operation: 'Hash Join', cost: tableScans.reduce((s, n) => s + n.cost, 0) * 1.5, rows: Math.round(tableScans[0].rows * 0.5), children: tableScans, filter: parsed.joins[0]?.condition }
  return { operation: parsed.orderBy.length ? 'Sort' : 'Result', cost: join.cost * 1.1, rows: join.rows, children: [join] }
}

export const SQL_TEMPLATES = [
  { name: '基础查询', sql: `SELECT id, username, email
FROM users
WHERE status = 'active'
LIMIT 100;` },
  { name: '多表JOIN', sql: `SELECT u.username, o.id AS order_id, p.name AS product, o.amount
FROM users u
INNER JOIN orders o ON u.id = o.user_id
INNER JOIN products p ON o.product_id = p.id
WHERE o.status = 'completed'
ORDER BY o.created_at DESC
LIMIT 50;` },
  { name: '聚合分析', sql: `SELECT c.name AS category, COUNT(o.id) AS order_count, SUM(o.amount) AS revenue, AVG(o.amount) AS avg_amount
FROM categories c
LEFT JOIN products p ON c.id = p.category_id
LEFT JOIN orders o ON p.id = o.product_id
GROUP BY c.id, c.name
HAVING COUNT(o.id) > 10
ORDER BY revenue DESC;` },
  { name: '子查询', sql: `SELECT username, email
FROM users
WHERE id IN (
  SELECT DISTINCT user_id
  FROM orders
  WHERE amount > 1000
  AND created_at >= '2024-01-01'
)
ORDER BY username;` },
  { name: '全表扫描', sql: `SELECT *
FROM orders
WHERE YEAR(created_at) = 2024;` },
]

export const SCHEMA_TABLES = SCHEMA

export const useSQLStore = defineStore('sql', () => {
  const sql = ref(SQL_TEMPLATES[0].sql)
  const parsed = ref<ParsedQuery | null>(null)
  const plan = ref<QueryPlan | null>(null)
  const activeSchema = ref<SQLTable | null>(null)

  function analyze() {
    parsed.value = parseSQL(sql.value)
    plan.value = buildPlan(parsed.value)
  }

  const complexityLabel = computed(() => {
    const c = parsed.value?.complexity || 0
    if (c <= 2) return { label: '简单', color: 'text-green-400' }
    if (c <= 5) return { label: '中等', color: 'text-yellow-400' }
    if (c <= 8) return { label: '复杂', color: 'text-orange-400' }
    return { label: '非常复杂', color: 'text-red-400' }
  })

  return { sql, parsed, plan, activeSchema, complexityLabel, analyze }
})
