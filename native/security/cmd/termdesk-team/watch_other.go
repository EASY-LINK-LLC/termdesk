//go:build !windows && !darwin

package main

func observe(string) (func(uint32) bool, func(), error) { return nil, nil, invalid }
