-- Phase 0: the RoleKart Worker routine runs one job at a time, so dispatch at most one run in flight.
-- Raise this once the routine's parallel limit is confirmed (open question 1).
update rolekart.config
   set value = '1', note = 'routine parallel limit: 1 for Phase 0 (confirmed by the Worker)'
 where key = 'in_flight_cap';
