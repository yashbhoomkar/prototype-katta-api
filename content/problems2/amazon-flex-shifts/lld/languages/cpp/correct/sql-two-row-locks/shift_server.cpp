// shift_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): SQL; one transaction locks the driver and the shift, so both limits are checked and written in one
// step. Why only HTTP here: routes, bodies, input checks and status codes; the queries and the rules are in shifts.h.
#include "katta.h"
#include "shifts.h"
using namespace katta;

// Why: the limit of the problem.
constexpr int MAX_PLACES = 500;
// Why made here: one client for each copy of the server, handed to the only struct that uses it.
ShiftStore store{Sql("shift_db")};
ShiftService shifts{store};

// Why structs: the bodies are declared with their fields; the front door has already checked their types.
struct Shift {
  long long starts_at;
  long long ends_at;
  long long places;
  static auto fields() {
    return std::tuple(field("starts_at", &Shift::starts_at), field("ends_at", &Shift::ends_at),
                      field("places", &Shift::places));
  }
};

struct Driver {
  std::string driver_id;
  static auto fields() { return std::tuple(field("driver_id", &Driver::driver_id)); }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const std::string& code) { throw HttpError(status, {{"error", code}}); }

// Why before any write: a refused shift leaves nothing behind.
void check(const Shift& body) {
  if (body.ends_at <= body.starts_at) fail(400, "invalid_time");
  if (body.places < 1 || body.places > MAX_PLACES) fail(400, "invalid_places");
}

void setup(Router& app) {
  // Why a random id: any server can make one without asking another.
  app.post("/shifts", 201, [](Shift body) -> Json {
    check(body);
    auto shift_id = random_id();
    try {
      store.add(shift_id, body.starts_at, body.ends_at, body.places);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"shift_id", shift_id}};
  });

  // Why the store decides: many drivers ask at the same moment.
  app.post("/shifts/{shift_id}/drivers", 201, [](std::string shift_id, Driver body) -> Json {
    try {
      auto error = shifts.take(shift_id, body.driver_id);
      if (error) fail(*error == "not_found" ? 404 : 409, *error);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"shift_id", shift_id}, {"driver_id", body.driver_id}};
  });

  // Why both records: the place and the driver's time are free again.
  app.del("/shifts/{shift_id}/drivers/{driver_id}", [](std::string shift_id, std::string driver_id) -> Json {
    try {
      if (!shifts.give_back(shift_id, driver_id)) fail(404, "not_found");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    return {{"left", true}};
  });

  // Why one read: the shift knows its number.
  app.get("/shifts/{shift_id}", [](std::string shift_id) -> Json {
    try {
      auto found = store.numbers(shift_id);
      if (!found) fail(404, "not_found");
      return {{"places", found->get<long long>("places")}, {"taken", found->get<long long>("taken")}};
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });
}
