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

}  // namespace katta
