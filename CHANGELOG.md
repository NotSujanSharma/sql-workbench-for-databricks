# Changelog

## 0.1.0

First release.

- **Run SQL on Databricks SQL warehouses** from `.sql` files: Ctrl+Enter (Cmd+Enter) runs the statement
  under the cursor or the selection, Ctrl+Shift+Enter runs the whole file, and a **▶ Run** link sits above
  every statement. A stopped warehouse starts by itself, and the status bar says when a query waits for it.
  Errors are underlined where Databricks reports them. Cancel stops the statement on the warehouse.
- **Results grid** with a tab per statement, sortable columns, typed columns and Copy as CSV.
- **Unity Catalog in the sidebar**: catalogs, schemas, tables and views, columns (with types, comments and
  partition columns), and the connection's SQL warehouse with its state. Browsing never starts the warehouse.
  Preview Rows, New Query for This Table, Show CREATE Statement and Copy Name on tables.
- **Each SQL file remembers its connection, catalog and schema**, including changes made with `USE CATALOG`
  and `USE SCHEMA`.
- **Autocomplete and hover** from Unity Catalog, with three-part names and backtick quoting.
- **Query history**, stored only on this computer, without results.
- **Five sign-in modes**: Azure service principal, Databricks service principal (OAuth M2M), your Microsoft
  account in VS Code, your Azure CLI login, or a Databricks CLI profile. Secrets stay in the OS credential store.
- **Corporate certificate support** for networks that inspect TLS, and **Show Diagnostics**.
- **MCP server for GitHub Copilot** (and language model tools on older VS Code): browse Unity Catalog, search
  tables, describe tables, run read-only queries and explain plans. Writes need a setting and your confirmation.
