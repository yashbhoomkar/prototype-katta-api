// booking_server.cpp -- the server's handlers. Copies are set on the canvas.
// Sample (correct): no cache; the database refuses a taken seat, numbers the bookings and answers the maps from its
// replicas. Why only HTTP here: routes, bodies and status codes; the rules and the queries are in bookings.h.
#include "bookings.h"
#include "katta.h"
using namespace katta;

// Why made here: one client for each copy of the server, handed to the only struct that uses it.
BookingStore store{Sql("bookings_db")};
BookingService service{store};

// Why a struct: the body is declared with its fields; the front door has already checked their types.
struct BookBody {
  std::string seat_id;
  std::string fan_id;
  static auto fields() {
    return std::tuple(field("seat_id", &BookBody::seat_id), field("fan_id", &BookBody::fan_id));
  }
};

// The description's error body, {"error": code}.
[[noreturn]] void fail(int status, const char* code) { throw HttpError(status, {{"error", code}}); }

void setup(Router& app) {
  // Why: fans see which seats of a show are sold.
  app.get("/shows/{show_id}/seats", [](std::string show_id) -> Json {
    try {
      return {{"show_id", show_id}, {"booked", store.seats(show_id)}};
    } catch (const DbUnavailable&) {
      // Why 503: a database that cannot be reached must never give a wrong answer.
      fail(503, "unavailable");
    }
  });

  // Why: a fan takes a seat only if it is free; 200 or 409.
  app.post("/shows/{show_id}/bookings", [](std::string show_id, BookBody body) -> Json {
    try {
      return service.book(show_id, body.seat_id, body.fan_id).as_answer();
    } catch (const SeatTaken&) {
      fail(409, "seat_taken");
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
  });

  // Why: the id of a booking opens it; 200 or 404.
  app.get("/bookings/{booking_id}", [](std::string booking_id) -> Json {
    std::optional<Booking> booking;
    try {
      booking = store.find(booking_id);
    } catch (const DbUnavailable&) {
      fail(503, "unavailable");
    }
    if (!booking) fail(404, "not_found");
    return booking->as_answer();
  });
}
