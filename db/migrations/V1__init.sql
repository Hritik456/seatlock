-- Times are UTC. The MySQL clock decides expiry, never the app clock.

CREATE TABLE users (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name       VARCHAR(80)  NOT NULL,
  email      VARCHAR(254) NULL COMMENT 'contact only: not unique, never used to log in',
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
);

CREATE TABLE events (
  id            BIGINT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name          VARCHAR(200)     NOT NULL,
  starts_at     DATETIME(3)      NOT NULL,
  sale_opens_at DATETIME(3)      NOT NULL,
  max_per_user  TINYINT UNSIGNED NOT NULL DEFAULT 4
);

CREATE TABLE bookings (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  public_id       CHAR(26)     CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'ULID, the bookingRef',
  user_id         BIGINT UNSIGNED NOT NULL,
  event_id        BIGINT UNSIGNED NOT NULL,
  status          ENUM('PENDING', 'CONFIRMED', 'EXPIRED', 'RECONCILIATION_PENDING') NOT NULL,
  amount_paise    INT UNSIGNED NOT NULL,
  idempotency_key VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NULL,
  request_hash    CHAR(64)     CHARACTER SET ascii COLLATE ascii_bin NULL,
  expires_at      DATETIME(3)  NOT NULL,
  created_at      DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_bookings_public_id (public_id),
  UNIQUE KEY uq_bookings_user_idempotency (user_id, idempotency_key),
  KEY ix_bookings_status_expires (status, expires_at),
  CONSTRAINT fk_bookings_user  FOREIGN KEY (user_id)  REFERENCES users (id)  ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_bookings_event FOREIGN KEY (event_id) REFERENCES events (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE TABLE seats (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id    BIGINT UNSIGNED NOT NULL,
  seat_no     VARCHAR(10)     NOT NULL,
  price_paise INT UNSIGNED    NOT NULL,
  status      ENUM('AVAILABLE', 'HELD', 'BOOKED') NOT NULL DEFAULT 'AVAILABLE',
  booking_id  BIGINT UNSIGNED NULL,
  held_until  DATETIME(3)     NULL,
  UNIQUE KEY uq_seats_event_seat_no (event_id, seat_no),
  KEY ix_seats_event_status (event_id, status),
  CONSTRAINT fk_seats_event   FOREIGN KEY (event_id)   REFERENCES events (id)   ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_seats_booking FOREIGN KEY (booking_id) REFERENCES bookings (id) ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- active_seat_id is the seat id while the booking is active, and NULL otherwise.
-- It deliberately has NO unique index here. V2 adds it, and that index is the last safety net
-- against a double booking. seatlock_naive never gets V2, so the naive demo can still oversell.
CREATE TABLE booking_seats (
  booking_id     BIGINT UNSIGNED NOT NULL,
  seat_id        BIGINT UNSIGNED NOT NULL,
  status         ENUM('PENDING', 'CONFIRMED', 'EXPIRED', 'RECONCILIATION_PENDING') NOT NULL,
  active_seat_id BIGINT UNSIGNED GENERATED ALWAYS AS (IF(status IN ('PENDING', 'CONFIRMED'), seat_id, NULL)) STORED,
  PRIMARY KEY (booking_id, seat_id),
  KEY ix_booking_seats_seat (seat_id),
  CONSTRAINT fk_booking_seats_booking FOREIGN KEY (booking_id) REFERENCES bookings (id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_booking_seats_seat    FOREIGN KEY (seat_id)    REFERENCES seats (id)    ON DELETE RESTRICT ON UPDATE RESTRICT
);
