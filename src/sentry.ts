import * as Sentry from '@sentry/react'

Sentry.init({
  dsn: 'https://29d2664528d2a6db7cbe70a47a54bc9f@o4511440507830272.ingest.us.sentry.io/4511440510779392',
  // Sentry collects user info by default, which includes inferring IP addresses.
  dataCollection: { userInfo: false },
})
