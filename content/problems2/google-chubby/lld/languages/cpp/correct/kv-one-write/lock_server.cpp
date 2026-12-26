// lock_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): key-value; each request is one conditional write, with no read before it.
#include "katta.h"
using namespace katta;

Kv table("locks");
// Why 300: the longest holding of the problem, so a crashed owner blocks the others for 5 minutes at most.
constexpr int MAX_SECONDS = 300;

// Why a map: the bodies are looked at field by field, to answer a wrong value with the problem's own error.
using Body = std::map<std::string, Json>;

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

// One value of the body, null when it is not there.
Json member(const Body& body, const std::string& key) {
  auto found = body.find(key);
  return found == body.end() ? Json() : found->second;
}

// Why before the store: a wrong value needs no write.
int check_seconds(const Json& seconds) {
  if (!seconds.is_integer() || seconds.get<long long>() < 1 || seconds.get<long long>() > MAX_SECONDS)
    fail(400, "invalid_seconds");
  return seconds.get<int>();
}

// Gives the new values, or nothing if the condition was not met.
// Why one write: the store checks and writes in one step.
// Why aliases in `names`: words such as "name" and "number" are reserved words of the store.
std::optional<Json> write(const std::string& name, const std::string& update, const std::string& condition,
                          std::map<std::string, std::string> names, Json values) {
  try {
    return table.update({{"name", name}}, update,
                        {.condition = condition, .names = std::move(names), .values = std::move(values),
                         .returns = "ALL_NEW"});
  } catch (const ConditionFailed&) {
    return std::nullopt;
  } catch (const KvUnavailable&) {
    fail(503, "unavailable");
  }
}

// Sets the end of the holding with this number. Why both conditions: an old owner and an ended lock are refused.
void change(const std::string& name, const Json& number, long long end, long long now) {
  if (!number.is_integer()) fail(409, "lost");
  if (!write(name, "SET #e = :end", "#n = :number AND #e > :now", {{"#n", "number"}, {"#e", "until_ms"}},
             {{":end", end}, {":number", number}, {":now", now}}))
    fail(409, "lost");
}

void setup(Router& app) {
  // Why the number is added by the store: two requests can never get the same one.
  app.post("/locks/{name}", 201, [](std::string name, Body body) -> Json {
    const int seconds = check_seconds(member(body, "seconds"));
    const long long now = now_ms();
    const long long end = now + seconds * 1000LL;
    const Json owner = body.contains("owner") ? body.at("owner") : Json("");
    const std::string owner_text = owner.is_string() ? owner.get<std::string>() : owner.dump();
    auto item = write(name, "SET #n = if_not_exists(#n, :zero) + :one, #o = :owner, #e = :end",
                      "attribute_not_exists(#e) OR #e <= :now", {{"#n", "number"}, {"#o", "owner"}, {"#e", "until_ms"}},
                      {{":zero", 0}, {":one", 1}, {":owner", owner_text},
                       {":end", end}, {":now", now}});
    if (!item) fail(409, "held");
    return {{"number", item->at("number").get<long long>()}, {"until", end / 1000}};
  });

  // Why the end is counted from now: the new holding time replaces the old one.
  app.put("/locks/{name}", [](std::string name, Body body) -> Json {
    const int seconds = check_seconds(member(body, "seconds"));
    const long long now = now_ms();
    const long long end = now + seconds * 1000LL;
    change(name, member(body, "number"), end, now);
    return {{"until", end / 1000}};
  });

  // Why an end of 0 and no delete: the item remembers the last number of the name.
  app.del("/locks/{name}", [](std::string name, Body body) -> Json {
    change(name, member(body, "number"), 0, now_ms());
    return {{"released", true}};
  });
}
