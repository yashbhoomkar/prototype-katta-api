// bookings.h -- what a booking is, how it is stored and the rule for taking a seat. No HTTP here.
// Sample (correct): no cache; the database refuses a taken seat, numbers the bookings and answers the maps.
#pragma once

#include <charconv>

#include "katta.h"
using namespace katta;

// Why its own exception: the rule says "taken" without knowing about status codes.
struct SeatTaken {};

// Why a struct: the link between a row's number and the booking id is kept in one place.
struct Booking {
  long long number;
  std::string show_id;
  std::string seat_id;
  std::string fan_id;

  // The row number behind a booking id, or nothing. Why exact: "b01" must not open the booking "b1". A number that
  // does not fit a BIGSERIAL was never made and must not reach the query.
  static std::optional<long long> number_of(const std::string& booking_id) {
    if (booking_id.size() < 2 || booking_id[0] != 'b' || (booking_id[1] == '0' && booking_id.size() > 2) ||
        booking_id.find_first_not_of("0123456789", 1) != std::string::npos) {
      return std::nullopt;
    }
    long long number = 0;
    auto end = booking_id.data() + booking_id.size();
    if (std::from_chars(booking_id.data() + 1, end, number).ec != std::errc()) return std::nullopt;
    return number;
  }

  // Why here: booking a seat and opening a booking answer with the same fields.
  Json as_answer() const {
    return {{"booking_id", "b" + std::to_string(number)}, {"show_id", show_id}, {"seat_id", seat_id},
            {"fan_id", fan_id}};
  }
};

// Why a struct: it alone talks to the database, so every query is in one place.
struct BookingStore {
  Sql db;

  // Why ORDER BY seat_id: the map lists the seats in order, straight from the unique index.
  Json seats(const std::string& show_id) {
    Json out = Json::array();
    for (const auto& row : db.query("SELECT seat_id FROM bookings WHERE show_id = $1 ORDER BY seat_id", show_id)) {
      out.push_back(row["seat_id"]);
    }
    return out;
  }

  // Why one INSERT: the database refuses a taken seat (UniqueViolation) even when two fans press at once.
  Booking add(const std::string& show_id, const std::string& seat_id, const std::string& fan_id) {
    auto row = db.query_one("INSERT INTO bookings (show_id, seat_id, fan_id) VALUES ($1, $2, $3) RETURNING n",
                            show_id, seat_id, fan_id);
    return {row->get<long long>("n"), show_id, seat_id, fan_id};
  }

  // Why: after a refused insert, to see whose seat it is.
  Booking holder_of(const std::string& show_id, const std::string& seat_id) {
    auto row = db.query_one("SELECT fan_id, n FROM bookings WHERE show_id = $1 AND seat_id = $2", show_id, seat_id);
    return {row.value().get<long long>("n"), show_id, seat_id, row.value().get<std::string>("fan_id")};
  }

  // The booking with this id, or nothing. Why no query for a bad id: there is no row it could be.
  std::optional<Booking> find(const std::string& booking_id) {
    auto number = Booking::number_of(booking_id);
    if (!number) return std::nullopt;
    auto row = db.query_one("SELECT show_id, seat_id, fan_id FROM bookings WHERE n = $1", *number);
    if (!row) return std::nullopt;
    return Booking{*number, row->get<std::string>("show_id"), row->get<std::string>("seat_id"),
                   row->get<std::string>("fan_id")};
  }
};

// Why a struct: taking a seat is a rule that joins two steps of the store.
struct BookingService {
  // Why passed in: the rule uses the store and never the database itself.
  BookingStore& store;

  // The fan's booking of the seat. Why SeatTaken: a seat is never sold twice.
  Booking book(const std::string& show_id, const std::string& seat_id, const std::string& fan_id) {
    try {
      return store.add(show_id, seat_id, fan_id);
    } catch (const UniqueViolation&) {
      // Why read after the refusal: the seat may be this fan's own, from a request whose answer was lost.
      auto booking = store.holder_of(show_id, seat_id);
      if (booking.fan_id != fan_id) throw SeatTaken();
      return booking;
    }
  }
};
