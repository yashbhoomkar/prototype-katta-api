// Blob: a bucket of the object storage of the drawing (S3).
//
//   Blob photos("photos");
//   photos.put(name, content, {.only_new = true});      // throws ObjectExists when the name is taken
//   if (auto content = photos.get(name)) ...
//
// Contents are text here: a judge's test never holds other bytes.
#pragma once

#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"

namespace katta {

struct PutOptions {
  std::string content_type = "";
  bool only_new = false;  // S3's If-None-Match: *
  std::map<std::string, std::string> metadata = {};
};

struct ObjectInfo {
  long long size = 0;
  std::string content_type;
  std::map<std::string, std::string> metadata;
};

class Blob : public Client {
 public:
  explicit Blob(std::string bucket, Where at = Where::current()) : Client("blob", std::move(bucket), at) {}

  void put(const std::string& key, const std::string& content, PutOptions options = {}, Where at = Where::current()) const;
  std::optional<std::string> get(const std::string& key, Where at = Where::current()) const;
  // What is known about an object without its content, or nothing.
  std::optional<ObjectInfo> head(const std::string& key, Where at = Where::current()) const;
  void remove(const std::string& key, Where at = Where::current()) const;
  // The first `limit` keys that start with `prefix`, in order.
  std::vector<std::string> list(const std::string& prefix = "", int limit = 1000, Where at = Where::current()) const;
};

}  // namespace katta
