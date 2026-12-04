package weathervane

// Card is the Farmhand card copy: plain sentences, no parentheses and no em or en dashes. The figures are the
// independent verification's (VERIFY.md), stated without "beats buy and hold", which depends on where a window ends.
var Card = struct {
	Name, Tagline, WhatItDoes, HowOften, Watches, Risk string
}{
	Name:    "Weathervane",
	Tagline: "Rides the 50-day trend and steps to cash when it breaks.",
	WhatItDoes: "Weathervane watches the daily close against its 50-day average. When the close rises more than 3 percent " +
		"above the average, it builds up to a 60 percent position in capped steps and keeps the rest in stablecoins. When " +
		"the close falls more than 3 percent below, it sells back to 100 percent stablecoins until the trend recovers.",
	HowOften: "Most weeks it does nothing. When the trend changes it steps in or out over about a day in capped chunks, " +
		"and it acts on the first check after midnight UTC.",
	Watches: "A News Gate holds new buys around Fed and inflation releases, exchange hacks, and stablecoin depegs. It " +
		"never holds a sale.",
	Risk: "Weathervane follows the 50-day trend. It can lose money, it lags simply holding during strong rallies, choppy " +
		"markets cause repeated small losses, and its past edge came from a few large trend moves that may not repeat.",
}
