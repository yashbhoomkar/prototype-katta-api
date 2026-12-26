// Kv: one table of a key-value store of the drawing (DynamoDB's operations and its expressions).
//
//   Kv links("links");
//   links.put({{"token", token}, {"revoked", false}}, {.condition = "attribute_not_exists(token)"});
//   links.update({{"token", token}}, "SET revoked = :yes", {.values = {{":yes", true}}});
//   auto link = links.get({{"token", token}}, {.consistent = true});
//
// A condition that does not hold throws ConditionFailed.
#pragma once

#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"

namespace katta {

// What a write may bring. names: aliases for reserved words, {{"#n", "name"}}; values: what stands for ":x".
struct KvWrite {
  std::string condition = "";
  std::map<std::string, std::string> names = {};
  Json values = Json::object();
  std::string returns = "";  // DynamoDB's ReturnValues: "ALL_NEW", "ALL_OLD", "UPDATED_NEW", "UPDATED_OLD"
};

struct KvRead {
  bool consistent = false;
  std::string projection = "";
  std::map<std::string, std::string> names = {};
};

struct KvQuery {
  std::map<std::string, std::string> names = {};
  Json values = Json::object();
  std::string filter = "";
  std::string projection = "";
  std::string index = "";
  std::optional<int> limit = std::nullopt;
  bool forward = true;     // false: from the highest sort key down
  bool consistent = false;
  Json start = nullptr;    // the `next` of the page before
};

struct KvPage {
  std::vector<Json> items;
  Json next;  // null on the last page
};

class Kv : public Client {
 public:
  explicit Kv(std::string table, Where at = Where::current()) : Client("kv", std::move(table), at) {}

  std::optional<Json> get(const Json& key, KvRead options = {}, Where at = Where::current()) const;
  // The three writes give what `returns` asks for: the values as an object, or null.
  Json put(const Json& item, KvWrite options = {}, Where at = Where::current()) const;
  Json update(const Json& key, const std::string& expression, KvWrite options = {}, Where at = Where::current()) const;
  Json remove(const Json& key, KvWrite options = {}, Where at = Where::current()) const;
  // One page of the items of one partition: query("owner = :o", {.values = {{":o", id}}}).
  KvPage query(const std::string& key_condition, KvQuery options = {}, Where at = Where::current()) const;

 private:
  Json write(const char* method, Json params, const KvWrite& options, const Where& at) const;
};

}  // namespace katta
