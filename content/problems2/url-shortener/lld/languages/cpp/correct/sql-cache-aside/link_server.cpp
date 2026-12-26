// link_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): one SQL table whose key is the code, with a cache in front of the opens (cache-aside).
// A found link is cached for at most 1 day and never past its expiry; refusals are not cached (the cache rule).
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <random>

#include "katta.h"
using namespace katta;

Sql db("links_db");
Redis cache("link_cache");
// Why 1 day: the problem lets a found link be kept until it expires; a day keeps the links of today's SMS in the cache
// and lets old campaigns go.
constexpr long long CACHE_SECONDS = 24 * 60 * 60;
// Why 7 letters and digits: 62**7 is about 3.5 million million codes, so a random pick almost never collides.
constexpr std::string_view CODE_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
constexpr int CODE_LENGTH = 7;
// Why a few tries: a collision is rare; a loop without a bound would hang on a full table.
constexpr int MAX_TRIES = 5;

// Why a struct: the body is declared here; the front door has already checked its types.
struct CreateLink {
  std::string url;
  std::optional<std::string> alias;
  std::optional<long long> expires_in_days;
  static auto fields() {
    return std::tuple(field("url", &CreateLink::url), field("alias", &CreateLink::alias),
                      field("expires_in_days", &CreateLink::expires_in_days));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// http:// or https://, and then at least one sign that is neither '/' nor a blank.
bool good_url(const std::string& url) {
  std::size_t host = url.starts_with("http://") ? 7 : url.starts_with("https://") ? 8 : 0;
  return host && host < url.size() && std::string_view("/ \t\n\r\f\v").find(url[host]) == std::string_view::npos;
}

// 4 to 16 letters and digits.
bool good_code(const std::string& code) {
  return code.size() >= 4 && code.size() <= 16 && code.find_first_not_of(CODE_CHARS) == std::string::npos;
}

// Why: the number of letters; a letter outside English is several bytes of which only the first counts.
std::size_t letters(const std::string& text) {
  return std::count_if(text.begin(), text.end(), [](char c) { return (c & 0xC0) != 0x80; });
}

// Seconds since 1970 of now, without the fraction.
long long now_s() { return now_ms() / 1000; }

// UTC ISO 8601 with Z, as the problem shows expires_at.
std::string iso(long long seconds) {
  using namespace std::chrono;
  sys_seconds moment{std::chrono::seconds{seconds}};
  year_month_day day{floor<days>(moment)};
  hh_mm_ss<std::chrono::seconds> time{moment - floor<days>(moment)};
  char text[32];
  std::snprintf(text, sizeof text, "%04d-%02u-%02uT%02d:%02d:%02dZ", static_cast<int>(day.year()),
                static_cast<unsigned>(day.month()), static_cast<unsigned>(day.day()),
                static_cast<int>(time.hours().count()), static_cast<int>(time.minutes().count()),
                static_cast<int>(time.seconds().count()));
  return text;
}

// The seconds since 1970 of a time the database gave, which is UTC.
long long seconds_of(const std::string& text) {
  using namespace std::chrono;
  int y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
  std::sscanf(text.c_str(), "%d-%d-%d%*c%d:%d:%d", &y, &mo, &d, &h, &mi, &s);
  sys_days day{year{y} / month(mo) / std::chrono::day(d)};
  return duration_cast<std::chrono::seconds>(day.time_since_epoch()).count() + h * 3600 + mi * 60 + s;
}

// Why its own function: a cache that cannot be reached counts as a miss, so the database still answers.
std::optional<std::string> cached(const std::string& code) {
  try {
    return cache.get(code);
  } catch (const RedisUnavailable&) {
    return std::nullopt;
  }
}

// Why its own function: an alias is the one create that can be refused (409) or take over an expired link.
std::string claim_alias(const std::string& alias, const std::string& url, const Json& expires) {
  try {
    db.exec("INSERT INTO links (code, url, expires_at) VALUES ($1, $2, $3)", alias, url, expires);
    return alias;
  } catch (const UniqueViolation&) {
    // Why one conditional UPDATE: of two creates racing for an expired alias only one statement can match the
    // row while it is still expired, so exactly one wins.
    // Why NOT picked: a code the service picked is never given to a second link, even once its link expired
    // (the problem says "no code is ever given to two links"); only an alias may be taken again.
    int changed = db.exec("UPDATE links SET url = $1, expires_at = $2 "
                          "WHERE code = $3 AND NOT picked AND expires_at <= now()", url, expires, alias);
    if (changed == 1) return alias;
    fail(409, "alias_taken");
  }
}

// Why its own function: a picked code must be new; the service, not marketing, chooses it.
std::string insert_picked(const std::string& url, const Json& expires) {
  std::random_device device;
  std::uniform_int_distribution<std::size_t> pick(0, CODE_CHARS.size() - 1);
  for (int i = 0; i < MAX_TRIES; ++i) {
    std::string code;
    for (int j = 0; j < CODE_LENGTH; ++j) code += CODE_CHARS[pick(device)];
    try {
      db.exec("INSERT INTO links (code, url, expires_at, picked) VALUES ($1, $2, $3, TRUE)", code, url, expires);
      return code;
    } catch (const UniqueViolation&) {
      // Why never reclaimed: a picked code is never given to two links, even after its link expired.
    }
  }
  throw std::runtime_error("no free code after several tries");
}

void setup(Router& app) {
  // Why: customers open a code; 200, 400, 404 or 410.
  app.get("/links/{code}", [](std::string code) -> Json {
    if (!good_code(code)) fail(400, "invalid_code");
    long long now = now_s();
    auto hit = cached(code);
    if (hit) {
      Json entry = Json::parse(*hit);
      // Why the expiry is checked on a hit too: an entry may outlive the link by up to its own time to live.
      if (!entry["expires_at"].is_null() && entry["expires_at"].get<long long>() <= now) fail(410, "gone");
      return {{"code", code}, {"url", entry["url"]}};
    }
    // Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported as done.
    std::optional<Row> row;
    try {
      row = db.query_one("SELECT url, expires_at FROM links WHERE code = $1", code);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    // Why a missing code is not cached: a not_found answer would hide a link created in the next 60 s for no gain.
    if (!row) fail(404, "not_found");
    std::string url = row->get<std::string>("url");
    auto stored = row->get<std::optional<std::string>>("expires_at");
    std::optional<long long> expires_at;
    if (stored) expires_at = seconds_of(*stored);
    if (expires_at && *expires_at <= now) fail(410, "gone");
    // Why the shorter of 1 day and the time left: the cache must never give the URL of a link that has expired.
    long long ttl = expires_at ? std::min(CACHE_SECONDS, *expires_at - now + 1) : CACHE_SECONDS;
    try {
      cache.set(code, Json{{"url", url}, {"expires_at", expires_at}}.dump(), {.ex = ttl});
    } catch (const RedisUnavailable&) {
      // Why nothing to do: the answer is from the database; the cache only saves the next lookup.
    }
    return {{"code", code}, {"url", url}};
  });

  // Why: marketing creates a link; 201, 400 or 409.
  app.post("/links", 201, [](CreateLink body) -> Json {
    if (!good_url(body.url) || letters(body.url) > 2048) fail(400, "invalid_url");
    if (body.alias && !good_code(*body.alias)) fail(400, "invalid_alias");
    auto days = body.expires_in_days;
    if (days && (*days < 1 || *days > 365)) fail(400, "invalid_expiry");
    // Why whole seconds: the stored instant and the returned expires_at are then the same.
    Json expires;
    if (days) expires = iso(now_s() + *days * 86400);
    // Why 503: a database that cannot be reached is not the caller's mistake, and nothing may be reported as done.
    std::string code;
    try {
      code = body.alias ? claim_alias(*body.alias, body.url, expires) : insert_picked(body.url, expires);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    // Why delete: an alias taken again must not be answered from an entry of its old link.
    try {
      cache.del(code);
    } catch (const RedisUnavailable&) {
      // Why nothing to do: the link is stored; an old link's entry ends at that link's expiry anyway.
    }
    Json out = {{"code", code}, {"url", body.url}};
    if (days) out["expires_at"] = expires;
    return out;
  });
}
