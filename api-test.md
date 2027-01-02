# API endpoints

Base URL: `http://localhost:5000`

All `/api/v1` routes marked **Auth** require `Authorization: Bearer <token>`. Tokens may be Firebase ID tokens or backend-issued tokens returned by password registration/login. Routes marked **Public** do not require authentication. Route access can still require a specific customer, Admin, Manager, cook, cashier, or other staff membership.

## System and authentication

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/` | Public |
| `GET` | `/api/health` | Public |
| `GET` | `/api/v1/auth/me` | Auth |
| `POST` | `/api/v1/users/register` | Public |
| `POST` | `/api/v1/users/login` | Public |

## Users

| Method | Endpoint | Access |
| --- | --- | --- |
| `POST` | `/api/v1/users/sync` | Auth |
| `GET` | `/api/v1/users/me` | Auth |
| `GET` | `/api/v1/users/me/memberships` | Auth |
| `POST` | `/api/v1/users/me/set-password` | Auth |
| `POST` | `/api/v1/users/me/logout` | Auth |
| `PATCH` | `/api/v1/users/me` | Auth |
| `POST` | `/api/v1/users/me/avatar` | Auth; multipart image upload |
| `DELETE` | `/api/v1/users/me/avatar` | Auth |

Registration accepts `{ "email": "...", "password": "...", "full_name": "..." }`; login accepts `{ "email": "...", "password": "..." }`. Both return a bearer token and user profile.

Avatar upload requires `Authorization: Bearer <Firebase ID token or backend-issued user token>` and `multipart/form-data` with one file field named `avatar`. JPEG, PNG, and WebP images are accepted up to 5 MB; the backend decodes and re-encodes the image data, ignoring the submitted filename and MIME type. Upload and deletion require authentication, but URLs use the existing public-read bucket and are readable by anyone who knows the URL. The response is `{ "success": true, "message": "Avatar updated successfully.", "user": { "id": "...", "email": "...", "full_name": "...", "phone": null, "avatar_url": "https://<storage-endpoint>/restaurant-public/user-avatars/<unique-name>.jpg", "created_at": "...", "updated_at": "..." } }`. Use a file field in Postman; do not set the multipart `Content-Type` header manually.

`DELETE /api/v1/users/me/avatar` requires the same authentication and clears only the authenticated user's avatar. It returns `{ "success": true, "message": "Avatar removed successfully.", "user": { "...": "...", "avatar_url": null } }`. A cleanup warning may be included if storage deletion fails after the profile was updated.

Error examples:

```json
{ "success": false, "message": "An avatar file is required." }
{ "success": false, "message": "Avatar image must be 5 MB or smaller." }
{ "success": false, "message": "Avatar image must be a JPEG, PNG, or WebP image." }
{ "success": false, "message": "Authentication required. Please provide a valid token." }
{ "success": false, "message": "Internal server error" }
```

Missing file or malformed image returns `400`; unsupported image formats return `415`; files over 5 MB return `413`; unauthenticated requests return `401`; missing user profiles return `404`; storage upload failures return `502`.

## Restaurants

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/restaurants` | Public |
| `GET` | `/api/v1/restaurants/:id` | Public |
| `GET` | `/api/v1/restaurants/:id/public-branches` | Public |
| `GET` | `/api/v1/restaurants/:id/branches` | Auth; restaurant-wide Admin, assigned Manager, or assigned Cashier; active branches only |
| `PATCH` | `/api/v1/restaurants/:id` | Auth; restaurant-wide Admin |

Public restaurant list/detail and table-QR responses, authenticated restaurant summary/update responses, and membership entries include `image_url` (string or `null`). `PATCH /api/v1/restaurants/:id` accepts `image_url` as an HTTP(S) URL or relative image path; send `null` or an empty string to clear it. URL schemes other than HTTP(S), protocol-relative URLs, control characters, backslashes, and values longer than 2048 characters are rejected.

There is no restaurant-creation HTTP endpoint; the documented INSERT is for trusted provisioning workflows.

The dashboard branch-list response remains `{ "success": true, "branches": [{ "id": "...", "restaurant_id": "...", "name": "..." }] }` and contains active branches only.

## Branches, tables, and branch menu

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/restaurants/:restaurantId/branches/manage` | Auth; restaurant-wide Admin or Manager assigned to branch(es); includes inactive branches |
| `POST` | `/api/v1/restaurants/:restaurantId/branches` | Auth; restaurant-wide Admin |
| `PATCH` | `/api/v1/branches/:id` | Auth; restaurant-wide Admin or assigned Manager for details; restaurant-wide Admin for status |
| `DELETE` | `/api/v1/branches/:id` | Auth; restaurant-wide Admin; soft-deactivates the branch |
| `GET` | `/api/v1/branches/:branchId/tables` | Auth; branch Manager or Admin |
| `POST` | `/api/v1/branches/:branchId/tables` | Auth; branch Manager or Admin |
| `PATCH` | `/api/v1/tables/:id` | Auth; branch Manager or Admin |
| `DELETE` | `/api/v1/tables/:id` | Auth; branch Manager or Admin |
| `GET` | `/api/v1/tables/qr/:token` | Public |
| `POST` | `/api/v1/branches/:branchId/menu-items` | Auth; branch Manager or Admin |
| `PATCH` | `/api/v1/branches/:branchId/menu-items/:menuItemId` | Auth; branch Manager or Admin |

Branch management listing at `/api/v1/restaurants/:restaurantId/branches/manage` includes active and inactive branches: restaurant-wide Admins see every branch in the restaurant, while Managers see only branches assigned through an active branch-specific membership. The dashboard path `/api/v1/restaurants/:id/branches` remains active-only and retains its compact response contract. Create requests use `{ "name": "...", "address": "...", "phone": null }`; `name` and `address` are required (maximum lengths 150 and 1000), and `phone` is optional, nullable, and at most 30 characters. Creation returns `201` with `{ "success": true, "branch": { "id": "...", "restaurant_id": "...", "name": "...", "address": "...", "phone": null, "status": "active", "created_at": "...", "updated_at": "..." } }`.

Detail updates use `PATCH /api/v1/branches/:id` with any of `{ "name": "...", "address": "...", "phone": null }`; branch status updates reuse that same route with `{ "status": "active" }` or `{ "status": "inactive" }`. Status and detail fields cannot be combined in one request. A detail-only update is allowed to the restaurant-wide Admin or assigned Manager; any request changing status requires a restaurant-wide Admin. Concurrent Admin status changes are serialized; the status written by the transaction that executes last is the resulting status. Successful management-list responses return `{ "success": true, "branches": [...] }`; successful updates return `{ "success": true, "branch": { ... } }` with the branch fields shown above. Invalid UUIDs or payloads return `400`, unauthorized or unknown branch scope returns `403`, an already-inactive branch on the legacy `DELETE` route returns `404`, and duplicate names within a restaurant return `409`. Existing `DELETE /api/v1/branches/:id` remains an Admin-only soft deactivation; branch records and related historical data are not deleted.

## Menu and categories

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/menu` | Public |
| `GET` | `/api/v1/menu/:id` | Public |
| `POST` | `/api/v1/menu` | Auth; restaurant-wide Admin or branch Manager |
| `GET` | `/api/v1/categories` | Public |
| `POST` | `/api/v1/categories` | Auth; restaurant-wide Admin |
| `PATCH` | `/api/v1/categories/:id` | Auth; restaurant-wide Admin |

## Staff

An active restaurant-wide Admin (`branch_id IS NULL`) can list and manage staff across the restaurant. An active Manager can list and manage staff only in their assigned active branches; unscoped Managers have no staff access. Manager writes must remain within assigned branches and cannot create restaurant-wide Admin memberships.

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/restaurants/:restaurantId/staff` | Auth; restaurant-wide Admin or Manager assigned to one or more active branches |
| `POST` | `/api/v1/restaurants/:restaurantId/staff` | Auth; restaurant-wide Admin or Manager assigned to the requested active branch |
| `PATCH` | `/api/v1/restaurants/:restaurantId/staff/:membershipId` | Auth; restaurant-wide Admin or Manager assigned to both the membership's current and requested branches |
| `DELETE` | `/api/v1/restaurants/:restaurantId/staff/:membershipId` | Auth; restaurant-wide Admin or Manager assigned to the membership's current branch |

## Orders and kitchen

| Method | Endpoint | Access |
| --- | --- | --- |
| `POST` | `/api/v1/orders` | Auth; customer |
| `GET` | `/api/v1/orders/me` | Auth; customer |
| `GET` | `/api/v1/orders/:id` | Auth; order owner |
| `PATCH` | `/api/v1/orders/:id/status` | Auth; staff role permitted for requested transition |
| `GET` | `/api/v1/orders/branch/:branchId` | Auth; restaurant-wide Admin or assigned branch Manager |
| `GET` | `/api/v1/orders/branch/:branchId/:orderId` | Auth; restaurant-wide Admin or assigned branch Manager |
| `GET` | `/api/v1/orders/branch/:branchId/summary` | Auth; restaurant-wide Admin or assigned branch Manager |
| `GET` | `/api/v1/orders/branch/:branchId/kitchen` | Auth; assigned cook, branch Manager, or restaurant-wide Admin |
| `GET` | `/api/v1/orders/restaurant/:restaurantId/summary` | Auth; restaurant-wide Admin |

## Kitchen

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/kitchen/branches/:branchId/stations` | Auth; authorized kitchen/branch staff |
| `POST` | `/api/v1/kitchen/branches/:branchId/stations` | Auth; branch Manager or restaurant-wide Admin |
| `PATCH` | `/api/v1/kitchen/branches/:branchId/stations/:stationId` | Auth; branch Manager or restaurant-wide Admin |
| `GET` | `/api/v1/kitchen/branches/:branchId/orders` | Auth; assigned cook, branch Manager, or restaurant-wide Admin |
| `GET` | `/api/v1/kitchen/branches/:branchId/orders/:orderId` | Auth; assigned cook, branch Manager, or restaurant-wide Admin |

## Payments

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/payments/aba-qr` | Public |
| `POST` | `/api/v1/payments/orders/:orderId` | Auth; order owner |
| `GET` | `/api/v1/payments/branch/:branchId/pending-orders` | Auth; authorized branch staff |
| `GET` | `/api/v1/payments/branch/:branchId/orders` | Auth; authorized branch staff |
| `POST` | `/api/v1/payments/:paymentId/confirm` | Auth; authorized payment staff |
| `POST` | `/api/v1/payments/:paymentId/reject` | Auth; authorized payment staff |
| `POST` | `/api/v1/payments/:paymentId/refund` | Auth; authorized payment staff |

## Inventory and kitchen preparation

| Method | Endpoint | Access |
| --- | --- | --- |
| `GET` | `/api/v1/inventory/restaurants/:restaurantId/ingredients` | Auth; authorized restaurant staff |
| `POST` | `/api/v1/inventory/restaurants/:restaurantId/ingredients` | Auth; authorized restaurant staff |
| `PATCH` | `/api/v1/inventory/ingredients/:ingredientId` | Auth; authorized restaurant staff |
| `GET` | `/api/v1/inventory/restaurants/:restaurantId/recipes` | Auth; authorized restaurant staff |
| `POST` | `/api/v1/inventory/restaurants/:restaurantId/recipes` | Auth; authorized restaurant staff |
| `PATCH` | `/api/v1/inventory/recipes/:recipeId` | Auth; authorized restaurant staff |
| `DELETE` | `/api/v1/inventory/recipes/:recipeId` | Auth; authorized restaurant staff |
| `GET` | `/api/v1/inventory/branches/:branchId` | Auth; assigned branch Manager or cook |
| `POST` | `/api/v1/inventory/branches/:branchId` | Auth; assigned branch Manager |
| `PATCH` | `/api/v1/inventory/branches/:branchId/:inventoryId/threshold` | Auth; assigned branch Manager |
| `POST` | `/api/v1/inventory/branches/:branchId/:inventoryId/movements` | Auth; assigned branch Manager |
| `GET` | `/api/v1/inventory/branches/:branchId/transactions` | Auth; assigned branch Manager or cook |
| `POST` | `/api/v1/inventory/branches/:branchId/orders/:orderId/items/:orderItemId/start-cooking` | Auth; assigned branch Manager or cook |
| `POST` | `/api/v1/inventory/branches/:branchId/consumption-batches` | Auth; assigned branch Manager |

## Realtime Socket.IO events

Socket.IO connects to the server root (`http://localhost:5000`) with an auth token in the handshake auth payload. Authenticated clients can request these room actions:

| Event | Payload | Access |
| --- | --- | --- |
| `branch:join` | `{ branchId, restaurantId? }` | Active restaurant-wide Admin or exact-branch staff (`manager`, `cook`, `server`, `cashier`) |
| `branch:leave` | `{ branchId }` | Authenticated connection |
| `order:join` | `{ orderId }` | Customer who owns the order |
| `order:leave` | `{ orderId }` | Authenticated connection |

Server events: `order:new` is emitted to `branch:${order.branch_id}` when payment confirmation accepts an order. `order:status_updated` is emitted to both `order:${order.id}` and `branch:${order.branch_id}` when an order's status changes. `kitchen:stations_updated` is emitted to `branch:${branchId}` when kitchen stations are created or updated.
