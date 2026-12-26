// api_b.cpp -- the server's handlers. The same handlers as api_a.cpp, for the second group of servers.
// Sample (wrong): the count is read and then written.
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
      // The flaw: the count is read and then written, so another server can read the same number in between.
      auto item = table.get({{"user_id", user_id}, {"minute", minute}}, {.consistent = true});
      calls = (item ? item->at("calls").get<long long>() : 0LL) + 1;
      table.put({{"user_id", user_id}, {"minute", minute}, {"calls", calls}, {"expires_at", (minute + 2) * MINUTE}});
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
