// share_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (wrong): The second revoke switches the link on again.
#include "katta.h"
using namespace katta;

Kv table("links");
// Why 16 bytes: a token that nobody can guess.
constexpr int TOKEN_BYTES = 16;

// Why a struct: the body is declared with its types; the front door has already checked them.
struct Share {
  int hours;
  static auto fields() { return std::tuple(field("hours", &Share::hours)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why random_id: the token is the only key to the trip.
  app.post("/trips/{trip_id}/links", 201, [](std::string trip_id, Share body) -> Json {
    if (body.hours < 1 || body.hours > 24) fail(400, "invalid_hours");
    const std::string token = random_id(TOKEN_BYTES);
    try {
      table.put({{"link_token", token}, {"trip_id", trip_id}, {"ends_at", now_ms() + body.hours * 3600000LL},
                 {"revoked", false}});
    } catch (const KvUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"token", token}};
  });

  // Why the condition: an update would else create a link that was never made.
  app.del("/links/{token}", [](std::string token) -> Json {
    try {
      auto old = table.get({{"link_token", token}}, {.consistent = true});
      // The flaw: a link that is already revoked gets false written, which opens it again.
      const bool yes = !(old && old->at("revoked").get<bool>());
      table.update({{"link_token", token}}, "SET revoked = :yes",
                   {.condition = "attribute_exists(link_token)", .values = {{":yes", yes}}});
    } catch (const ConditionFailed&) {
      fail(404, "not_found");
    } catch (const KvUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"revoked", true}};
  });

  // Why a consistent read: a revoke must be seen within 5 seconds.
  app.get("/links/{token}", [](std::string token) -> Json {
    try {
      auto link = table.get({{"link_token", token}}, {.consistent = true});
      if (!link) fail(404, "not_found");
      if (link->at("revoked").get<bool>() || now_ms() >= link->at("ends_at").get<long long>()) fail(410, "ended");
      return {{"trip_id", link->at("trip_id")}};
    } catch (const KvUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
