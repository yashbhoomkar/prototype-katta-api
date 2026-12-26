// Search: a search engine of the drawing (OpenSearch). Queries are its own JSON.
//
//   Search engine("restaurant_index");
//   engine.index("restaurants", id, {{"name", name}, {"area", area}});
//   for (const Json& hit : engine.search("restaurants", {{"query", {{"term", {{"area", area}}}}}})["hits"]["hits"]) ...
#pragma once

#include <optional>
#include <string>
#include <utility>

#include "client.h"
#include "errors.h"

namespace katta {

struct IndexingOptions {
  bool refresh = false;  // true: a search that starts after this call finds it
};

class Search : public Client {
 public:
  explicit Search(std::string engine, Where at = Where::current()) : Client("search", std::move(engine), at) {}

  // Writes a whole document; one with this id is replaced.
  void index(const std::string& index, const std::string& id, const Json& document, IndexingOptions options = {}, Where at = Where::current()) const;
  // The document, or nothing.
  std::optional<Json> get(const std::string& index, const std::string& id, Where at = Where::current()) const;
  // False when there was none.
  bool remove(const std::string& index, const std::string& id, IndexingOptions options = {}, Where at = Where::current()) const;
  // The engine's whole answer.
  Json search(const std::string& index, const Json& body, Where at = Where::current()) const;
};

}  // namespace katta
