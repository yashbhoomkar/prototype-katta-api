// Redis: a cache of the drawing. Each method is one Redis command, named like it.
//
//   Redis cache("list_cache");
//   cache.set(key, text, {.ex = 4});            // SET key text EX 4
//   if (auto hit = cache.get(key)) return Json::parse(*hit);
//
// Why every answer is text, a number or "nothing": that is all Redis knows; a value of your own goes in as Json(...).dump().
#pragma once

#include <map>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "client.h"
#include "errors.h"

namespace katta {

// The words that may follow SET. Why a struct: `{.ex = 60, .nx = true}` reads like the command itself.
struct SetOptions {
  std::optional<long long> ex = std::nullopt;  // ends after so many seconds
  std::optional<long long> px = std::nullopt;  // ends after so many milliseconds
  bool nx = false;                             // only when the key is not there yet
  bool xx = false;                             // only when the key is there
  bool keepttl = false;                        // keep the old end
};

// The words that may follow ZADD.
struct ZaddOptions {
  bool nx = false, xx = false, ch = false, gt = false, lt = false;
};

class Redis : public Client {
 public:
  using Scored = std::pair<std::string, double>;

  explicit Redis(std::string part, Where at = Where::current()) : Client("redis", std::move(part), at) {}

  // ---- strings ----
  // False when nx or xx kept it from being set.
  bool set(const std::string& key, const Json& value, SetOptions options = {}, Where at = Where::current()) const;
  // Sets it and gives back what was there before (SET with GET), in one step; nothing if the key was not there.
  std::optional<std::string> set_get(const std::string& key, const Json& value, SetOptions options = {}, Where at = Where::current()) const;
  std::optional<std::string> get(const std::string& key, Where at = Where::current()) const { return run<std::optional<std::string>>("get", {key}, at); }
  std::vector<std::optional<std::string>> mget(const std::vector<std::string>& keys, Where at = Where::current()) const;
  // Why `del`: `delete` is a word of the language. How many keys were there.
  int del(const std::string& key, Where at = Where::current()) const { return run<int>("delete", {key}, at); }
  int del(const std::vector<std::string>& keys, Where at = Where::current()) const { return run<int>("delete", texts(keys), at); }
  bool exists(const std::string& key, Where at = Where::current()) const { return run<int>("exists", {key}, at) > 0; }
  long long incr(const std::string& key, long long by = 1, Where at = Where::current()) const { return run<long long>("incr", {key, by}, at); }
  long long decr(const std::string& key, long long by = 1, Where at = Where::current()) const { return run<long long>("decr", {key, by}, at); }

  // ---- time to live, in seconds ----
  bool expire(const std::string& key, long long seconds, Where at = Where::current()) const { return truth("expire", {key, seconds}, at); }
  // -1: it never ends; -2: there is no such key
  long long ttl(const std::string& key, Where at = Where::current()) const { return run<long long>("ttl", {key}, at); }

  // ---- hashes ----
  int hset(const std::string& key, const std::string& field, const Json& value, Where at = Where::current()) const { return run<int>("hset", {key, field, value}, at); }
  int hset(const std::string& key, const std::map<std::string, Json>& fields, Where at = Where::current()) const;
  std::optional<std::string> hget(const std::string& key, const std::string& field, Where at = Where::current()) const { return run<std::optional<std::string>>("hget", {key, field}, at); }
  std::map<std::string, std::string> hgetall(const std::string& key, Where at = Where::current()) const { return run<std::map<std::string, std::string>>("hgetall", {key}, at); }
  long long hincrby(const std::string& key, const std::string& field, long long by = 1, Where at = Where::current()) const { return run<long long>("hincrby", {key, field, by}, at); }
  int hdel(const std::string& key, const std::string& field, Where at = Where::current()) const { return run<int>("hdel", {key, field}, at); }

  // ---- sorted sets ----
  int zadd(const std::string& key, const std::map<std::string, double>& scores, ZaddOptions options = {}, Where at = Where::current()) const;
  int zadd(const std::string& key, const std::string& member, double score, ZaddOptions options = {}, Where at = Where::current()) const { return zadd(key, {{member, score}}, options, at); }
  double zincrby(const std::string& key, double by, const std::string& member, Where at = Where::current()) const { return run<double>("zincrby", {key, by, member}, at); }
  // From the lowest score (zrange) or the highest (zrevrange); both ends count, -1 is the last.
  std::vector<std::string> zrange(const std::string& key, long long from, long long to, Where at = Where::current()) const { return run<std::vector<std::string>>("zrange", {key, from, to}, at); }
  std::vector<std::string> zrevrange(const std::string& key, long long from, long long to, Where at = Where::current()) const { return run<std::vector<std::string>>("zrevrange", {key, from, to}, at); }
  std::vector<Scored> zrange_with_scores(const std::string& key, long long from, long long to, Where at = Where::current()) const { return scored("zrange", key, from, to, at); }
  std::vector<Scored> zrevrange_with_scores(const std::string& key, long long from, long long to, Where at = Where::current()) const { return scored("zrevrange", key, from, to, at); }
  std::optional<long long> zrank(const std::string& key, const std::string& member, Where at = Where::current()) const { return run<std::optional<long long>>("zrank", {key, member}, at); }
  std::optional<long long> zrevrank(const std::string& key, const std::string& member, Where at = Where::current()) const { return run<std::optional<long long>>("zrevrank", {key, member}, at); }
  std::optional<double> zscore(const std::string& key, const std::string& member, Where at = Where::current()) const { return run<std::optional<double>>("zscore", {key, member}, at); }
  long long zcard(const std::string& key, Where at = Where::current()) const { return run<long long>("zcard", {key}, at); }
  int zrem(const std::string& key, const std::string& member, Where at = Where::current()) const { return run<int>("zrem", {key, member}, at); }
  // The bounds are a number, "(5" (without 5 itself), "-inf" or "+inf".
  int zremrangebyscore(const std::string& key, const Json& min, const Json& max, Where at = Where::current()) const { return run<int>("zremrangebyscore", {key, min, max}, at); }
  long long zcount(const std::string& key, const Json& min, const Json& max, Where at = Where::current()) const { return run<long long>("zcount", {key, min, max}, at); }

  // ---- lists ----
  long long lpush(const std::string& key, const Json& value, Where at = Where::current()) const { return run<long long>("lpush", {key, value}, at); }
  long long rpush(const std::string& key, const Json& value, Where at = Where::current()) const { return run<long long>("rpush", {key, value}, at); }
  std::optional<std::string> lpop(const std::string& key, Where at = Where::current()) const { return run<std::optional<std::string>>("lpop", {key}, at); }
  std::optional<std::string> rpop(const std::string& key, Where at = Where::current()) const { return run<std::optional<std::string>>("rpop", {key}, at); }
  std::vector<std::string> lrange(const std::string& key, long long from, long long to, Where at = Where::current()) const { return run<std::vector<std::string>>("lrange", {key, from, to}, at); }
  void ltrim(const std::string& key, long long from, long long to, Where at = Where::current()) const { ask("ltrim", {key, from, to}, Json::object(), at); }

 private:
  template <class T> T run(const char* method, Json::Array args, const Where& at) const { return ask(method, std::move(args), Json::object(), at).template get<T>(); }
  static Json::Array texts(const std::vector<std::string>& list) { return Json::Array(list.begin(), list.end()); }
  // Why: Redis answers some commands with OK, with 1 or 0, or with nothing; all three mean yes or no
  static bool yes(const Json& answer) { return !(answer.is_null() || answer == Json(false) || answer == Json(0)); }
  bool truth(const char* method, Json::Array args, const Where& at) const { return yes(ask(method, std::move(args), Json::object(), at)); }
  std::vector<Scored> scored(const char* method, const std::string& key, long long from, long long to, const Where& at) const;
};

}  // namespace katta
