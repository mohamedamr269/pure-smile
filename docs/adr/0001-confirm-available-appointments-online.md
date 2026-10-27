# Confirm Available Appointments Online

**Status: accepted**

The website will confirm an appointment immediately when the selected doctor has enough available time for the service and its configurable buffer. The availability check and reservation must prevent two patients from taking overlapping time with the same doctor; staff do not approve individual bookings. Patients choose a doctor first and then a service offered by that doctor. Staff maintain recurring weekly hours and date-specific exceptions in a restricted scheduling panel. Booking starts are offered every 15 minutes, appointments use Cairo time (`Africa/Cairo`), bookings are limited to the next 30 days and must start at least two hours from now, and only services with a defined duration are bookable online. Doctor availability is the only capacity constraint in the first version; no deposit or phone verification is required.

Patient email is optional. When provided and delivery is available, the clinic sends a confirmation and a secure self-service link that can change or cancel an appointment up to 24 hours before it starts. The appointment remains confirmed if email is absent or delivery fails; the website shows the confirmation, and the patient contacts the clinic to make changes when no link was delivered. Staff update or cancel appointments in the panel and contact affected patients manually.

The current fixed time choices are demo data. Automatic confirmation must not be enabled until real doctor hours, service durations, and schedule exceptions have been entered. The current application has no staff sign-in or appointment email delivery configured; those capabilities are prerequisites for the scheduling panel and email self-service flow.
