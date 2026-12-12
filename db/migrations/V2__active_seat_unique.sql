-- The last safety net against a double booking: MySQL rejects a second active booking for the same seat,
-- even if Redis and the conditional UPDATE both failed to stop it.
-- seatlock_naive and seatlock_naive_test stay on V1 (Flyway target=1).
ALTER TABLE booking_seats ADD UNIQUE KEY uq_booking_seats_active_seat (active_seat_id);
