# Sign-in with common providers

Twigpage works with any provider that speaks OpenID Connect. The general settings are in
[installation.md](installation.md#3-set-up-the-sign-in-provider) and [configuration.md](configuration.md). This page
has the details for two common ones, and answers for the usual problems.

## How people and groups are matched

- A person is recognised by the issuer and the `sub` claim, never by the email address. Some providers give every
  registered application its own `sub` values. **Keep the registration**: after a new one, people would get new, empty
  accounts in Twigpage.
- A group in Twigpage can name a group of the provider (Administration → Groups → "Group in the sign-in provider"). It
  must be written exactly as the provider sends it, which may be an ID and not a name. Memberships are updated at every
  sign-in. People added by hand stay.

## Microsoft Entra ID

1. **Register an application** in the Entra admin centre, for accounts in your own directory only. Redirect address:
   platform "Web", `<PUBLIC_URL>/api/v1/auth/callback`.
2. **Create a client secret** and put its value into `secrets/oidc_client_secret`. It expires: note the date.
3. **Send groups**: under "Token configuration", add a groups claim with "Groups assigned to the application", and assign
   the groups under "Enterprise applications → your application → Users and groups". Without this limit, people in many
   groups get no list at all; Twigpage then keeps their memberships as they were and writes a warning to the log.
4. **Send the address**: add the optional claim `email` to the ID token.

```
OIDC_ISSUER=https://login.microsoftonline.com/<directory id>/v2.0
OIDC_CLIENT_ID=<application id>
ADMIN_GROUPS=<object id of a group>
```

Entra sends the **object ID** of a group, not its name. Use it in `ADMIN_GROUPS` and in the groups of Twigpage.

Entra sends no `email_verified`, so addresses in `ADMIN_USERS` do not count. Use `ADMIN_GROUPS`, or set
`OIDC_TRUST_EMAIL=true` if only your administrators can change addresses in the directory.

To use app roles instead of groups, define them at the application and set `OIDC_CLAIM_GROUPS=roles`.

## Keycloak

1. Create a client with "Client authentication" on and the standard flow. Valid redirect address:
   `<PUBLIC_URL>/api/v1/auth/callback`.
2. In the client's own scope, add a mapper of the type "Group Membership" with the token claim name `groups`, for the ID
   token. With "Full group path" on, names look like `/team`; write them that way in Twigpage or turn it off.

```
OIDC_ISSUER=https://id.example.com/realms/<realm>
OIDC_CLIENT_ID=<client id>
```

## If something does not work

| What you see | Reason |
| --- | --- |
| The provider says that the redirect address does not match | `PUBLIC_URL` must be exactly the address people use, with `https://` and without a path at the end. |
| People return to the sign-in page after signing in | The proxy does not pass on the host name and the protocol. See the proxy chapter in [installation.md](installation.md#6-reverse-proxy). |
| Nobody is administrator | Look for `ADMIN_USERS` in the app's log: it says when an address does not count because the provider did not verify it. |
| Groups stay empty | The name in Twigpage is not what the provider sends (often an ID), or the claim is missing. Sign in again after a change. |
