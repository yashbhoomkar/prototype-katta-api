// import_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): the earlier row of a product counts; the flaw is in import_worker.cpp.
#include <algorithm>

#include "katta.h"
using namespace katta;

Sql db("import_db");
Queue jobs("import_jobs");
// Why 1000: rows stored with one statement.
constexpr std::size_t INSERT_ROWS = 1000;

// Why any object: the body has no declared fields.
using Body = std::map<std::string, Json>;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// Why: a value that is missing or no text is still read as a text.
std::string text(const Body& body, const std::string& key) {
  auto found = body.find(key);
  if (found == body.end() || found->second.is_null()) return "None";
  return found->second.is_string() ? found->second.get<std::string>() : found->second.dump();
}

// The rows of the list, which must not be empty.
std::vector<Json> rows_of(const Body& body) {
  auto found = body.find("rows");
  if (found == body.end() || !found->second.is_array() || found->second.empty()) fail(400, "empty_list");
  return found->second.get<std::vector<Json>>();
}

// Why one statement for many rows: no round trip for each.
void store_rows(Transaction& tx, const std::string& import_id, const std::vector<Json>& rows) {
  for (std::size_t start = 0; start < rows.size(); start += INSERT_ROWS) {
    std::string marks;
    std::vector<Json> values;
    for (std::size_t i = start; i < std::min(rows.size(), start + INSERT_ROWS); ++i) {
      auto n = values.size();
      marks += (marks.empty() ? "($" : ", ($") + std::to_string(n + 1);
      for (std::size_t k = 2; k <= 5; ++k) marks += ", $" + std::to_string(n + k);
      marks += ")";
      const Json& row = rows[i];
      values.insert(values.end(), {import_id, i + 1, row.at("product_id"), row.at("name"), row.at("cents")});
    }
    tx.exec("INSERT INTO import_rows (import_id, row_no, product_id, name, cents) VALUES " + marks, values);
  }
}

// The import's row. Why here: two endpoints answer not found the same way.
Row state(const std::string& import_id) {
  auto row = db.query_one("SELECT total, next_row, done, failed FROM imports WHERE import_id = $1", import_id);
  if (!row) fail(404, "not_found");
  return *row;
}

void setup(Router& app) {
  // Why one transaction for the import and its rows: an accepted list is there whole. Why the message also on a
  // repeat: the first try may have failed after the save.
  app.post("/imports", 202, [](Body body) -> Json {
    auto rows = rows_of(body);
    // Why the id is made from the key: a repeat finds the same import without another index.
    auto import_id = sha256(text(body, "import_key")).substr(0, 32);
    try {
      auto tx = db.begin();
      if (tx.exec("INSERT INTO imports (import_id, total, next_row, done, failed) VALUES ($1, $2, 1, 0, 0) "
                  "ON CONFLICT (import_id) DO NOTHING", import_id, rows.size())) {
        store_rows(tx, import_id, rows);
      }
      tx.commit();
      jobs.send({{"import_id", import_id}});
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    } catch (const QueueError&) {
      fail(503, "unavailable");
    }
    return {{"import_id", import_id}};
  });

  // Why the status follows from the place: it cannot disagree with the counts, which are in the same row.
  app.get("/imports/{import_id}", [](std::string import_id) -> Json {
    try {
      auto row = state(import_id);
      auto total = row.get<long long>("total");
      auto status = row.get<long long>("next_row") > total ? "finished" : "running";
      return {{"status", status}, {"done", row["done"]}, {"failed", row["failed"]}, {"total", total}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why from the stored rows below the place reached: they are the bad rows found so far.
  app.get("/imports/{import_id}/errors", [](std::string import_id) -> Json {
    Json errors = Json::array();
    try {
      auto next_row = state(import_id).get<long long>("next_row");
      for (const auto& row : db.query("SELECT row_no FROM import_rows WHERE import_id = $1 AND row_no < $2 "
                                      "AND cents < 0 ORDER BY row_no", import_id, next_row)) {
        errors.push_back({{"row", row["row_no"]}, {"reason", "invalid_cents"}});
      }
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"errors", errors}};
  });

  // Why one lookup by the key.
  app.get("/products/{product_id}", [](std::string product_id) -> Json {
    try {
      auto row = db.query_one("SELECT name, cents FROM products WHERE product_id = $1", product_id);
      if (!row) fail(404, "not_found");
      return {{"name", (*row)["name"]}, {"cents", (*row)["cents"]}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
