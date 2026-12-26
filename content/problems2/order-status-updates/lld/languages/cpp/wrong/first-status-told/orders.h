// orders.h -- an order's steps, where it is stored, cached and announced, and the rules. No HTTP here.
#pragma once

#include <array>

#include "katta.h"
using namespace katta;

// Why in this order: the problem's five steps; a status's seq is its place here, counted from 1.
inline const std::array<std::string, 5> STATUSES = {"placed", "preparing", "picked_up", "on_the_way", "delivered"};
// Why 1 day: an order is delivered within the hour, and after that its status is hardly read.
inline constexpr long long CACHE_SECONDS = 24 * 60 * 60;
// Why 12 bytes: order ids that do not collide and cannot be guessed from one another.
inline constexpr int ID_BYTES = 12;

// Why their own exceptions: the rules say what is wrong without knowing about status codes.
struct NotFound {};
struct KeyReused {};
struct BadTransition {};

// An order's step number and customer.
struct Loaded {
  int seq;
  std::string customer_id;
};

// The order a key made.
struct Placed {
  std::string order_id;
  std::string customer_id;
  std::string restaurant_id;
  int seq;
};

// Why a class: it alone talks to the database, so every query is in one place.
class OrderStore {
 public:
  // Why passed in: the server makes the client; the store only uses it.
  explicit OrderStore(Sql& db) : db_(db) {}

  // The order's step number and customer. Why NotFound here: every request refuses an unknown id.
  Loaded load(const std::string& order_id) {
    auto row = db_.query_one("SELECT seq, customer_id FROM orders WHERE order_id = $1", order_id);
    if (!row) throw NotFound{};
    return {row->get<int>("seq"), row->get<std::string>("customer_id")};
  }

  // The new order's id, or nothing if the key has an order. Why the unique key: only the first request with a
  // key makes an order.
  std::optional<std::string> add(const std::string& customer_id, const std::string& restaurant_id,
                                 const std::string& key) {
    auto row = db_.query_one("INSERT INTO orders (order_id, customer_id, restaurant_id, idempotency_key) "
                             "VALUES ($1, $2, $3, $4) ON CONFLICT (idempotency_key) DO NOTHING RETURNING order_id",
                             random_id(ID_BYTES), customer_id, restaurant_id, key);
    if (!row) return std::nullopt;
    return row->get<std::string>("order_id");
  }

  // The order this key made.
  Placed with_key(const std::string& key) {
    auto row = db_.query_one("SELECT order_id, customer_id, restaurant_id, seq FROM orders WHERE idempotency_key = $1",
                             key);
    return {row->get<std::string>("order_id"), row->get<std::string>("customer_id"),
            row->get<std::string>("restaurant_id"), row->get<int>("seq")};
  }

  // True if the order was still at step seq. Why the step before in the WHERE: of two changes that arrive
  // together only one can move the order.
  bool move(const std::string& order_id, int want, int seq) {
    return db_.query_one("UPDATE orders SET seq = $1 WHERE order_id = $2 AND seq = $3 RETURNING seq",
                         want, order_id, seq).has_value();
  }

 private:
  Sql& db_;
};

// Why a class: it alone talks to the cache, and a cache that cannot be reached never fails a request.
class StatusCache {
 public:
  // Why passed in: the server makes the client.
  explicit StatusCache(Redis& cache) : cache_(cache) {}

  // The step number, if it is kept. Why a miss on failure: a status must still show.
  std::optional<double> get(const std::string& order_id) {
    try {
      return cache_.zscore("order:" + order_id, "seq");
    } catch (const RedisUnavailable&) {
      return std::nullopt;
    }
  }

  // Why a sorted set with gt: the copy can only move forward, so a slow reader cannot put an old status back.
  void keep(const std::string& order_id, int seq) {
    try {
      cache_.zadd("order:" + order_id, "seq", seq, {.gt = true});
      cache_.expire("order:" + order_id, CACHE_SECONDS);
    } catch (const RedisUnavailable&) {
      // Why nothing to do: the answer comes from the database anyway.
    }
  }

 private:
  Redis& cache_;
};

// Why a class: it alone talks to the queue, and writes the message the push worker reads.
class Changes {
 public:
  // Why passed in: the server makes the client.
  explicit Changes(Queue& queue) : queue_(queue) {}

  // Why errors pass on: the courier must hear that the push was not queued.
  void publish(const std::string& order_id, const std::string& customer_id, int seq) {
    queue_.send({{"order_id", order_id}, {"customer_id", customer_id}, {"status", STATUSES[seq - 1]}, {"seq", seq}});
  }

 private:
  Queue& queue_;
};

// An order and the step it is at.
struct At {
  std::string order_id;
  int seq;
};

// Why a class: each request is a rule that joins the database, the cache and the queue.
class OrderService {
 public:
  // Why passed in: the rules use the three classes and never a client itself.
  OrderService(OrderStore& store, StatusCache& cache, Changes& changes)
      : store_(store), cache_(cache), changes_(changes) {}

  // The step number. Why cache first: most requests are status reads of a few watched orders.
  int status(const std::string& order_id) {
    auto kept = cache_.get(order_id);
    if (kept) return static_cast<int>(*kept);
    int seq = store_.load(order_id).seq;
    cache_.keep(order_id, seq);
    return seq;
  }

  // Why a repeat answers the same order: the app may send a request twice.
  At place(const std::string& customer_id, const std::string& restaurant_id, const std::string& key) {
    auto order_id = store_.add(customer_id, restaurant_id, key);
    if (order_id) return {*order_id, 1};
    Placed first = store_.with_key(key);
    // Why compared: a key used by another order must not show that order.
    if (first.customer_id != customer_id || first.restaurant_id != restaurant_id) throw KeyReused{};
    return {first.order_id, first.seq};
  }

  // The step the order is now at. Why only from the step before: no step can be skipped or undone.
  int change(const std::string& order_id, int want) {
    Loaded order = store_.load(order_id);
    int seq = order.seq;
    if (want == seq + 1) {
      bool moved = store_.move(order_id, want, seq);
      // Why read again on no row: another request moved the order, maybe to this very status.
      seq = moved ? want : store_.load(order_id).seq;
    }
    if (seq != want) throw BadTransition{};
    // The flaw: asking for the first status, which the order has, sends a push.
    if (want == 1) changes_.publish(order_id, order.customer_id, seq);
    cache_.keep(order_id, seq);
    // Why also when the order already had the status: a retry after a lost message sends it again, and the push
    // service drops a second one by its key. Step 1 is the new order, which is not pushed.
    if (seq > 1) changes_.publish(order_id, order.customer_id, seq);
    return seq;
  }

 private:
  OrderStore& store_;
  StatusCache& cache_;
  Changes& changes_;
};
