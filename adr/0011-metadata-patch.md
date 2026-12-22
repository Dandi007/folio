# ADR-0011 · Metadata 局部更新

独立参数保留整份替换和清空的旧语义。合并前和提交时分别校验同一个 revision，避免覆盖并发更新。

局部更新优先用 `folio_update_case` 的 `metadata_patch`，传对象和 `expected_revision`。嵌套对象递归合并，`null` 删除键，数组和标量整体替换。例如 `{"app":{"color":null}}` 只删除颜色，保留角色。空补丁保留全部字段。与 `metadata` 同传返回 `INVALID_INPUT`。
