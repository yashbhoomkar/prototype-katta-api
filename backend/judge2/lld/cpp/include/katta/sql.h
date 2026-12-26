// Sql: a SQL database of the drawing.
//
//   Sql db("stock_db");
//   auto row = db.query_one("SELECT left_count FROM products WHERE product_id = $1", id);
//   auto tx = db.begin();  ...  tx.commit();
//
// Why $1 and not ?: it is what PostgreSQL itself reads (libpq, pqxx). Why a transaction is an object that rolls back by
// itself: an early return or an exception must never leave a half-done change behind. NOTE for Python readers: there,
// leaving `with db.transaction():` commits; here only commit() does.
// There is no target_session_attrs here: a C++ design states nothing, so it reads the primary (test L-G17).
#pragma once

#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"

namespace katta {

// One row of an answer. row.get<int>("left_count"), or row.get<int>(0) by position.
class Row {
 public:
  Row(std::shared_ptr<const std::vector<std::string>> columns, Json::Array values)
      : columns_(std::move(columns)), values_(std::move(values)) {}

  template <class T> T get(std::string_view column) const { return read<T>((*this)[column]); }
  template <class T> T get(int column) const { return read<T>((*this)[column]); }
  const Json& operator[](std::string_view column) const;
  const Json& operator[](const char* column) const { return (*this)[std::string_view(column)]; }
  const Json& operator[](int column) const;
  // The row as an object, to answer it as it is.
  Json json() const;

  // Every row of a database's reply.
  static std::vector<Row> all(const Json& reply);

 private:
  // Why 0 and 1 are taken as a bool: the simulator stores a BOOLEAN so, and gives the number back when two tables have a
  // column of one name, or for an expression such as `left_count > 0`
  template <class T> static T read(const Json& value) {
    if constexpr (std::is_same_v<T, bool>) {
      if (value.is_integer()) return value.template get<long long>() != 0;
    }
    return value.template get<T>();
  }
  // Why shared: a thousand rows have one list of names
  std::shared_ptr<const std::vector<std::string>> columns_;
  Json::Array values_;
};

// What a connection and a transaction can both do.
class SqlRunner : public Client {
 public:
  // All rows of a statement (empty for one that returns none). Values: one argument each, or one std::vector<Json>.
  template <class... Values> std::vector<Row> query(Text sql, const Values&... values) const {
    return Row::all(run(sql, values_of(values...)));
  }
  // The first row, or nothing.
  template <class... Values> std::optional<Row> query_one(Text sql, const Values&... values) const {
    auto found = Row::all(run(sql, values_of(values...)));
    if (found.empty()) return std::nullopt;
    return std::move(found.front());
  }
  // Runs a statement and returns how many rows it changed.
  template <class... Values> int exec(Text sql, const Values&... values) const {
    return run(sql, values_of(values...)).at("rowcount").template get<int>();
  }

 protected:
  using Client::Client;
  Json run(const Text& sql, Json::Array values) const;
};

class Sql;

// An open transaction. It rolls back when it goes out of scope, unless commit() was called.
class Transaction : public SqlRunner {
 public:
  Transaction(Transaction&& other) noexcept : SqlRunner(other), token_(std::move(other.token_)), open_(std::exchange(other.open_, false)) {}
  Transaction(const Transaction&) = delete;
  Transaction& operator=(const Transaction&) = delete;
  Transaction& operator=(Transaction&&) = delete;
  ~Transaction();

  void commit(Where at = Where::current());
  void rollback(Where at = Where::current());
  // A transaction inside this one (a savepoint): undone alone, kept only when this one commits.
  Transaction begin(Where at = Where::current()) const;

 private:
  friend class Sql;
  Transaction(const SqlRunner& of, Json token) : SqlRunner(of), token_(std::move(token)), open_(true) {}
  Json token_;
  bool open_;
};

class Sql : public SqlRunner {
 public:
  explicit Sql(std::string part, Where at = Where::current()) : SqlRunner("sql", std::move(part), at) {}
  Transaction begin(Where at = Where::current()) const;
};

}  // namespace katta
