# SQL 查询可视化与执行计划分析器
Monaco Editor SQL编辑 · 语法树Canvas渲染 · ER图 · 查询复杂度评分

## 功能
- SQL 语法解析（类型 / 表 / 列 / JOIN / WHERE / 复杂度评分）
- 表别名自动还原：分析多表查询时提取 `FROM/JOIN` 中的别名映射，把 SELECT 列、JOIN 条件、WHERE 条件、ORDER/GROUP BY 中的 `别名.列` 统一还原为 `完整表名.列` 展示（解析结果、执行计划树、ER 图均使用完整表名）
- 执行计划树、ER 关联图、优化建议
