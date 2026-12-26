// Docs: one collection of a document database of the drawing (MongoDB's operations). Filters and updates are Json.
//
//   Docs areas("areas");
//   areas.update_one({{"_id", id}}, {{"$set", {{"squares", squares}}}}, {.upsert = true});
//   for (const Json& d : areas.find({{"squares", square}}, {.fields = {{"_id", 1}}, .sort = {{"_id", 1}}})) ...
//
// An id the database made itself is {"$oid": "..."}, as MongoDB writes it in JSON; it is found again by the same value.
// There is no read preference here: a C++ design states nothing, so it reads the newest (test L-G17).
#pragma once

#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"

namespace katta {

struct FindOptions {
  Json fields = nullptr;  // which fields: {{"_id", 1}, {"name", 1}}
  Json sort = nullptr;    // {{"score", -1}, {"_id", 1}}: in this order; 1 rising, -1 falling
  int skip = 0;
  int limit = 0;          // 0: all
};

struct UpsertOptions { bool upsert = false; };

struct FindAndUpdateOptions {
  Json fields = nullptr;
  Json sort = nullptr;
  bool upsert = false;
  bool after = false;  // true: the document as it is after the change
};

struct IndexOptions {
  bool unique = false;
  std::optional<int> expire_after_seconds = std::nullopt;
};

struct UpdateResult {
  int matched = 0;
  int modified = 0;
  Json upserted_id;  // null when nothing was added
};

class Docs : public Client {
 public:
  explicit Docs(std::string collection, Where at = Where::current()) : Client("docs", std::move(collection), at) {}

  // The new document's _id.
  Json insert_one(const Json& document, Where at = Where::current()) const;
  std::vector<Json> insert_many(const std::vector<Json>& documents, Where at = Where::current()) const;
  std::vector<Json> find(const Json& filter, FindOptions options = {}, Where at = Where::current()) const;
  std::optional<Json> find_one(const Json& filter, FindOptions options = {}, Where at = Where::current()) const;
  long long count(const Json& filter, Where at = Where::current()) const;
  UpdateResult update_one(const Json& filter, const Json& update, UpsertOptions options = {}, Where at = Where::current()) const;
  UpdateResult update_many(const Json& filter, const Json& update, UpsertOptions options = {}, Where at = Where::current()) const;
  std::optional<Json> find_one_and_update(const Json& filter, const Json& update, FindAndUpdateOptions options = {}, Where at = Where::current()) const;
  int delete_one(const Json& filter, Where at = Where::current()) const;
  int delete_many(const Json& filter, Where at = Where::current()) const;
  std::string create_index(const Json& keys, IndexOptions options = {}, Where at = Where::current()) const;
};

}  // namespace katta
