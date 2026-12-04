package main

// Strategies built on the Farmhand SDK register themselves when linked in. To add your own, import its package here
// with a blank import and rebuild; there is no dynamic loading.
import (
	_ "github.com/Papi94/frog-farm-xyz/backend/farmhands/schedulebuyer"
	_ "github.com/Papi94/frog-farm-xyz/backend/farmhands/trenchdigger"
	_ "github.com/Papi94/frog-farm-xyz/backend/farmhands/weathervane"
)
