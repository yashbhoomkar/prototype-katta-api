// Cql: a wide-column database of the drawing (Cassandra's CQL). Values stand at `?`, as in a prepared statement.
//
//   Cql db("change_rows");
//   auto rows = db.query("SELECT pos, who FROM by_item WHERE item_id = ? LIMIT 51", id);
//   bool added = db.exec("INSERT INTO seen (person_id, at_ms) VALUES (?, ?) IF NOT EXISTS", id, now);
// There is no consistency level here: a C++ design states nothing, so it reads the newest (test L-G17).
#pragma once

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"
#include "sql.h"

namespace katta {

class Cql : public Client {
 public:
  explicit Cql(std::string keyspace, Where at = Where::current()) : Client("cql", std::move(keyspace), at) {}

  template <class... Values> std::vector<Row> query(Text cql, const Values&... values) const {
    return Row::all(run(cql, values_of(values...)));
  }
  // The first row, or nothing. After an IF that did not hold it is the row that was there, with "[applied]" false.
  template <class... Values> std::optional<Row> query_one(Text cql, const Values&... values) const {
    auto found = query(cql, values...);
    if (found.empty()) return std::nullopt;
    return std::move(found.front());
  }
  // Runs a statement. False only when its IF did not hold.
  template <class... Values> bool exec(Text cql, const Values&... values) const {
    return !(run(cql, values_of(values...)).at("applied") == Json(false));
  }

 private:
  Json run(const Text& cql, Json::Array values) const;
};

}  // namespace katta
