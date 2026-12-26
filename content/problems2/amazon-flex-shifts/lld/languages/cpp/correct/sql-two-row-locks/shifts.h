// shifts.h -- how shifts and bookings are stored, and the rules for taking and giving back a place. No HTTP here.
// Sample (correct): SQL; one transaction locks the driver and the shift.
#pragma once

#include "katta.h"
using namespace katta;

// Why a struct of its own: it alone talks to the database, so every query is in one place. Each method takes the
// connection or the open transaction, so the rules say which steps belong together.
struct ShiftStore {
  Sql db;

  // Why offered here: the rules group steps without touching the database itself.
  Transaction transaction() { return db.begin(); }

  // Why the count in the shift's row: it is read without counting bookings.
  void add(const std::string& shift_id, long long starts_at, long long ends_at, long long places) {
    db.exec("INSERT INTO shifts (shift_id, starts_at, ends_at, places, taken) VALUES ($1, $2, $3, $4, 0)",
            shift_id, starts_at, ends_at, places);
  }

  // The shift's row, or nothing. Why always the driver first: two requests can then never wait for each other.
  std::optional<Row> lock(Transaction& tx, const std::string& shift_id, const std::string& driver_id) {
    tx.exec("INSERT INTO drivers (driver_id) VALUES ($1) ON CONFLICT (driver_id) DO NOTHING", driver_id);
    tx.query("SELECT 1 FROM drivers WHERE driver_id = $1 FOR UPDATE", driver_id);
    return tx.query_one("SELECT starts_at, ends_at, places, taken FROM shifts WHERE shift_id = $1 FOR UPDATE",
                        shift_id);
  }

  // Why: asking again for a shift the driver has is not a second booking.
  bool has(Transaction& tx, const std::string& driver_id, const std::string& shift_id) {
    return tx.query_one("SELECT 1 FROM bookings WHERE driver_id = $1 AND shift_id = $2", driver_id, shift_id)
        .has_value();
  }

  // True if a booking of the driver is in this time. Why strictly: a shift that starts when another ends does not
  // overlap it.
  bool overlapping(Transaction& tx, const std::string& driver_id, long long starts_at, long long ends_at) {
    return tx.query_one("SELECT 1 FROM bookings WHERE driver_id = $1 AND starts_at < $2 AND ends_at > $3 LIMIT 1",
                        driver_id, ends_at, starts_at)
        .has_value();
  }

  // Why both writes together: the booking and the shift's count must agree.
  void book(Transaction& tx, const std::string& driver_id, const std::string& shift_id, long long starts_at,
            long long ends_at) {
    tx.exec("INSERT INTO bookings (driver_id, shift_id, starts_at, ends_at) VALUES ($1, $2, $3, $4)",
            driver_id, shift_id, starts_at, ends_at);
    tx.exec("UPDATE shifts SET taken = taken + 1 WHERE shift_id = $1", shift_id);
  }

  // True if there was a booking to remove.
  bool unbook(Transaction& tx, const std::string& driver_id, const std::string& shift_id) {
    return tx.exec("DELETE FROM bookings WHERE driver_id = $1 AND shift_id = $2", driver_id, shift_id) > 0;
  }

  // Why: the shift's count goes down with its booking.
  void free_place(Transaction& tx, const std::string& shift_id) {
    tx.exec("UPDATE shifts SET taken = taken - 1 WHERE shift_id = $1", shift_id);
  }

  // The row with places and taken, or nothing.
  std::optional<Row> numbers(const std::string& shift_id) {
    return db.query_one("SELECT places, taken FROM shifts WHERE shift_id = $1", shift_id);
  }
};

// Why a struct: taking and giving back a place are rules that join several steps under the same locks.
struct ShiftService {
  // Why passed in: the rules use the store and never the database itself.
  ShiftStore& store;

  // An error code, or nothing if the driver has the place.
  std::optional<std::string> take(const std::string& shift_id, const std::string& driver_id) {
    auto tx = store.transaction();
    auto shift = store.lock(tx, shift_id, driver_id);
    std::optional<std::string> error;
    if (!shift) {
      error = "not_found";
    } else if (!store.has(tx, driver_id, shift_id)) {
      auto starts_at = shift->get<long long>("starts_at");
      auto ends_at = shift->get<long long>("ends_at");
      if (store.overlapping(tx, driver_id, starts_at, ends_at)) {
        error = "overlaps";
      } else if (shift->get<int>("taken") >= shift->get<int>("places")) {
        error = "full";
      } else {
        store.book(tx, driver_id, shift_id, starts_at, ends_at);
      }
    }
    tx.commit();
    return error;
  }

  // False if the driver has no place there.
  bool give_back(const std::string& shift_id, const std::string& driver_id) {
    auto tx = store.transaction();
    bool left = store.lock(tx, shift_id, driver_id) && store.unbook(tx, driver_id, shift_id);
    if (left) store.free_place(tx, shift_id);
    tx.commit();
    return left;
  }
};
