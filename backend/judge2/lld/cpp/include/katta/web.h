// Http: calls another service of the drawing.
//
//   Http push("push_service", {.timeout_ms = 3000});
//   auto reply = push.post("/pushes", {{"user_id", id}}, {.headers = {{"Idempotency-Key", key}}});
//   if (reply.ok()) ...
//
// An answer with a 4xx or 5xx is an answer. No answer at all (too slow, broken connection) throws HttpUnavailable.
#pragma once

#include <map>
#include <optional>
#include <string>
#include <utility>

#include "client.h"
#include "errors.h"

namespace katta {

struct HttpSettings {
  int timeout_ms = 5000;
};

struct HttpOptions {
  std::map<std::string, std::string> headers = {};
  std::map<std::string, std::string> query = {};
  std::optional<int> timeout_ms = std::nullopt;  // for this call alone
};

struct Reply {
  int status = 0;
  std::map<std::string, std::string> headers;  // names in small letters
  std::string body;

  bool ok() const { return status >= 200 && status < 300; }
  // The body as JSON.
  Json json() const { return Json::parse(body); }
  // Throws HttpRefused unless ok(). Why: in a worker, a throw is what brings the message back.
  void expect_ok(Where at = Where::current()) const;
};

class Http : public Client {
 public:
  explicit Http(std::string service, HttpSettings settings = {}, Where at = Where::current()) : Client("http", std::move(service), at), settings_(settings) {}

  Reply get(const std::string& path, HttpOptions options = {}, Where at = Where::current()) const { return send("GET", path, nullptr, options, at); }
  Reply post(const std::string& path, const Json& body, HttpOptions options = {}, Where at = Where::current()) const { return send("POST", path, &body, options, at); }
  Reply put(const std::string& path, const Json& body, HttpOptions options = {}, Where at = Where::current()) const { return send("PUT", path, &body, options, at); }
  Reply patch(const std::string& path, const Json& body, HttpOptions options = {}, Where at = Where::current()) const { return send("PATCH", path, &body, options, at); }
  // Why `del`: `delete` is a word of the language.
  Reply del(const std::string& path, HttpOptions options = {}, Where at = Where::current()) const { return send("DELETE", path, nullptr, options, at); }

 private:
  Reply send(const char* method, const std::string& path, const Json* body, const HttpOptions& options, const Where& at) const;
  HttpSettings settings_;
};

}  // namespace katta
