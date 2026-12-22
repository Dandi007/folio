# ADR-0011 · Partial Metadata updates

Separate the patch from replacement to preserve existing clear operations. Require the same revision at read and commit so concurrent changes cause a conflict.

Prefer `metadata_patch` on `folio_update_case` for partial updates. Send an object with `expected_revision`. Merge nested objects recursively, delete keys with `null`, and replace arrays and scalar values. For example, `{"app":{"color":null}}` removes the color while retaining the role. An empty patch leaves the fields unchanged. Supplying both `metadata` and `metadata_patch` returns `INVALID_INPUT`.
