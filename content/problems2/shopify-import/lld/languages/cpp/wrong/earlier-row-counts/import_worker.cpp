// import_worker.cpp -- the worker that imports the rows of one list. Copies are set on the canvas.
// Sample (wrong): reads a batch backwards, so the earlier row of a product counts.
#include "katta.h"
using namespace katta;

Sql db("import_db");
// Why 500: a batch holds its locks for a few milliseconds only.
constexpr int BATCH = 500;

// Why one statement: no round trip for each product. Why a map: one statement may not change a product twice, and it
// is sorted, so two imports lock the same products in the same order and cannot block each other for good.
void write_products(Transaction& tx, const std::map<std::string, std::pair<Json, Json>>& good) {
  std::string marks;
  std::vector<Json> values;
  for (const auto& [product_id, product] : good) {
    auto n = values.size();
    marks += (marks.empty() ? "($" : ", ($") + std::to_string(n + 1) + ", $" + std::to_string(n + 2) + ", $" +
             std::to_string(n + 3) + ")";
    values.insert(values.end(), {product_id, product.first, product.second});
  }
  tx.exec("INSERT INTO products (product_id, name, cents) VALUES " + marks +
          " ON CONFLICT (product_id) DO UPDATE SET name = EXCLUDED.name, cents = EXCLUDED.cents", values);
}

// Imports the next rows; false when none are left. Why the import's row is locked: a second delivery of the same
// message waits and then sees the new place, so no row is counted twice.
bool one_batch(const std::string& import_id) {
  auto tx = db.begin();
  auto state = tx.query_one("SELECT total, next_row FROM imports WHERE import_id = $1 FOR UPDATE", import_id).value();
  auto next_row = state.get<long long>("next_row");
  if (next_row > state.get<long long>("total")) return false;
  auto rows = tx.query("SELECT product_id, name, cents FROM import_rows WHERE import_id = $1 AND row_no >= $2 "
                       "AND row_no < $3 ORDER BY row_no DESC", import_id, next_row, next_row + BATCH);
  // The flaw: the rows come from last to first, so the earlier row of a product replaces the later one.
  std::map<std::string, std::pair<Json, Json>> good;
  long long bad = 0;
  for (const auto& row : rows) {
    if (row.get<long long>("cents") < 0) {
      ++bad;
    } else {
      good[row.get<std::string>("product_id")] = {row["name"], row["cents"]};
    }
  }
  if (!good.empty()) write_products(tx, good);
  auto count = static_cast<long long>(rows.size());
  tx.exec("UPDATE imports SET next_row = next_row + $1, done = done + $2, failed = failed + $3 WHERE import_id = $4",
          count, count - bad, bad, import_id);
  tx.commit();
  return true;
}

// Why no catch: a failed batch leaves the message in the queue, and the work goes on where it stopped.
void on_message(const Message& msg) {
  auto import_id = msg.json().at("import_id").get<std::string>();
  while (one_batch(import_id)) {
  }
}
