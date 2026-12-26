// The errors a handler can catch. They carry the name of our Python class in `kind`, and form the same families, so
// the Python and the C++ solution of a problem read alike.
#pragma once

#include <stdexcept>
#include <string>
#include <utility>

namespace katta {

// The base of every error that comes from a part.
struct PartError : std::runtime_error {
  std::string kind;   // the Python class: "UniqueViolation"
  std::string file;   // where the call was made, for the message of an error nobody catches
  int line = 0;
  PartError(std::string kind, const std::string& message, std::string file = "", int line = 0)
      : std::runtime_error(message), kind(std::move(kind)), file(std::move(file)), line(line) {}
};

// ---- SQL (psycopg's families) ----
struct DbError : PartError { using PartError::PartError; };
// The database cannot be reached, is slow or was stopped: the one a handler turns into a 503. psycopg: OperationalError.
struct DbUnavailable : DbError { using DbError::DbError; };
struct QueryCanceled : DbUnavailable { using DbUnavailable::DbUnavailable; };
struct DeadlockDetected : DbUnavailable { using DbUnavailable::DbUnavailable; };
struct LockNotAvailable : DbUnavailable { using DbUnavailable::DbUnavailable; };
struct SerializationFailure : DbUnavailable { using DbUnavailable::DbUnavailable; };
// A rule of a table was broken.
struct IntegrityError : DbError { using DbError::DbError; };
struct UniqueViolation : IntegrityError { using IntegrityError::IntegrityError; };
struct NotNullViolation : IntegrityError { using IntegrityError::IntegrityError; };
struct CheckViolation : IntegrityError { using IntegrityError::IntegrityError; };
struct ForeignKeyViolation : IntegrityError { using IntegrityError::IntegrityError; };

// Why each store has the same two: a handler either turns "this store cannot be reached or is slow" into a 503, or it
// catches everything the store can say. `catch (const PartError&)` is every store at once.

// ---- Redis ----
struct RedisError : PartError { using PartError::PartError; };
struct RedisUnavailable : RedisError { using RedisError::RedisError; };

// ---- key-value ----
struct KvError : PartError { using PartError::PartError; };
struct KvUnavailable : KvError { using KvError::KvError; };
// The condition of a write did not hold; nothing was changed.
struct ConditionFailed : KvError { using KvError::KvError; };

// ---- queue ----
struct QueueError : PartError { using PartError::PartError; };
struct QueueUnavailable : QueueError { using QueueError::QueueError; };

// ---- documents ----
struct DocsError : PartError { using PartError::PartError; };
struct DocsUnavailable : DocsError { using DocsError::DocsError; };
// A second document with a value that a unique index allows once.
struct DuplicateKey : DocsError { using DocsError::DocsError; };

}  // namespace katta
