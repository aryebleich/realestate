# REST API v1

All endpoints need a signed-in session (the `__Host-sid` cookie set by Google sign-in).
Writes must be JSON (`Content-Type: application/json`, otherwise 415). Money is integer cents,
dates are `YYYY-MM-DD`. `GET /api/v1` returns a machine-readable description of every resource,
its fields, types, enums and which are required.

| Method | Path | |
|---|---|---|
| GET | `/api/v1` | schema |
| GET | `/api/v1/me` | caller, roles, headline numbers |
| GET | `/api/v1/:resource` | list; filter by any ref or enum field, `q`, `page`, `per_page` (max 100) |
| POST | `/api/v1/:resource` | create (201 + `Location`) |
| GET | `/api/v1/:resource/:id` | read |
| PATCH | `/api/v1/:resource/:id` | update some fields |
| DELETE | `/api/v1/:resource/:id` | delete, where the policy allows (204) |
| GET | `/api/v1/:resource/:id/audit` | change history (audited resources; admins and managers) |
| GET, POST | `/api/v1/leases/:id/residents` | residents on a lease |
| DELETE | `/api/v1/leases/:id/residents/:residentId` | |
| GET, POST | `/api/v1/properties/:id/owners` | ownership shares (total ≤ 100%) |
| DELETE | `/api/v1/properties/:id/owners/:ownerId` | |

Resources: `properties`, `buildings`, `floor_plans`, `units`, `owners`, `residents`, `leases`,
`vendors`, `work_orders`, `payments`. (The `documents` table exists; its upload endpoints come
with the leases/residents phase.)

Responses: `{ "data": … }` for one record, `{ "data": [...], "total", "page", "pages", "per_page" }` for lists.
Errors: `400 {"error":"Validation failed","details":[…]}`, `403` (allowed to see but not to do this),
`404` (missing or outside your scope), `413`, `415`, `500 {"error":"Internal error"}` (details only in server logs).

```bash
curl -b "__Host-sid=…" https://your-domain/api/v1/units?property_id=3
curl -b "__Host-sid=…" -H 'content-type: application/json' \
  -d '{"property_id":3,"unit_number":"2B","bedrooms":2,"market_rent_cents":185000}' \
  https://your-domain/api/v1/units
```
