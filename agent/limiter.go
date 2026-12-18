package main

import (
	"sync"
	"time"
)

// limiter caps requests per client IP (per minute and per day) and for the whole
// site (per day). Counters live in memory: a restart resets them, which is fine
// for a single small instance.
type limiter struct {
	perMinute int
	perDay    int
	globalDay int
	now       func() time.Time

	mu      sync.Mutex
	clients map[string]*clientWindow
	day     string
	total   int
}

type clientWindow struct {
	minute      int64
	minuteCount int
	dayCount    int
}

type limitResult int

const (
	limitOK limitResult = iota
	limitClient
	limitGlobal
)

func newLimiter(perMinute, perDay, globalDay int) *limiter {
	return &limiter{
		perMinute: perMinute,
		perDay:    perDay,
		globalDay: globalDay,
		now:       time.Now,
		clients:   map[string]*clientWindow{},
	}
}

// allow records one request from ip and reports whether it may proceed.
func (l *limiter) allow(ip string) limitResult {
	now := l.now().UTC()
	day := now.Format("2006-01-02")
	minute := now.Unix() / 60

	l.mu.Lock()
	defer l.mu.Unlock()

	if day != l.day {
		l.day = day
		l.total = 0
		l.clients = map[string]*clientWindow{}
	}
	if l.total >= l.globalDay {
		return limitGlobal
	}
	c := l.clients[ip]
	if c == nil {
		c = &clientWindow{}
		l.clients[ip] = c
	}
	if c.minute != minute {
		c.minute = minute
		c.minuteCount = 0
	}
	if c.minuteCount >= l.perMinute || c.dayCount >= l.perDay {
		return limitClient
	}
	c.minuteCount++
	c.dayCount++
	l.total++
	return limitOK
}
