// api_b.cpp -- the server's handlers. The same handlers as api_a.cpp, for the second group of servers.
// Sample (correct): one key-value item for each user and clock minute, raised by an atomic add.
#include "katta.h"
using namespace katta;

Kv table("call_counts");
// Why 100: the problem allows the 100th call of a minute and refuses the 101st.
constexpr long long LIMIT = 100;
constexpr long long MINUTE = 60;

// Why from the clock: every server copy gets the same number for the same minute, with no talk between them.
long long this_minute() { return now_ms() / 1000 / MINUTE; }

void setup(Router& app) {
  // Why: partners' calls are counted and answered at once.
  app.post("/users/{user_id}/check", [](std::string user_id) -> Json {
    long long minute = this_minute();
    long long calls = 0;
    try {
      // Why ADD with UPDATED_NEW: one atomic write that adds and returns, so two calls get two different numbers.
      // Why the end of the next minute: the item is of no use after its own minute, and the table drops it.
      Json out = table.update({{"user_id", user_id}, {"minute", minute}}, "ADD calls :one SET expires_at = :end",
                              {.values = {{":one", 1}, {":end", (minute + 2) * MINUTE}}, .returns = "UPDATED_NEW"});
      calls = out["calls"].get<long long>();
    } catch (const KvError&) {
      // Why 503: a call that was not counted must not be answered with a made-up count (a rule of the problem).
      throw HttpError(503, {{"error", "unavailable"}});
    }
    return {{"allowed", calls <= LIMIT}, {"calls", calls}};
  });

  // Why: the partner dashboard shows this minute's count and changes nothing.
  app.get("/users/{user_id}/usage", [](std::string user_id) -> Json {
    std::optional<Json> item;
    try {
      item = table.get({{"user_id", user_id}, {"minute", this_minute()}});
    } catch (const KvError&) {
      throw HttpError(503, {{"error", "unavailable"}});
    }
    return {{"user_id", user_id}, {"calls", item ? item->at("calls").get<long long>() : 0LL}};
  });
}
